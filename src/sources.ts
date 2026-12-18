import type { AppConfig, CourseSourceConfig } from "./config.js";
import type { StudyDatabase } from "./database.js";
import type { CourseRecord, ExtractedLink, SourceRecord } from "./types.js";
import { classifyExternalLink } from "./web/classify.js";
import { canonicalizeUrl, inferCourseScope, isAllowedByPolicy } from "./web/url.js";

export function validateManualSource(input: string, config: AppConfig): string {
  const url = canonicalizeUrl(input);
  const classification = url && classifyExternalLink(url, config.websiteAllowlist);
  if (!url || !classification || !classification.crawlable || classification.type === "website_file") {
    throw new Error("Provide an allowlisted HTTPS NTNU website or Math Wiki page without credentials or a file link.");
  }
  const { hostname, pathname } = new URL(url);
  const scope = inferCourseScope(url);
  if ((hostname === "www.ntnu.no" && (scope.allowedPathPrefixes.includes("/") || /^\/(ansatte|nyheter|om)(\/|$)/i.test(pathname))) ||
      (hostname === "wiki.math.ntnu.no" && pathname === "/") ||
      !isAllowedByPolicy(url, { rootUrl: url, ...scope, includePatterns: [], excludePatterns: [], maxDepth: 0, maxPages: 1 })) {
    throw new Error("Provide a course-specific page outside authentication and administrative paths.");
  }
  return url;
}

// An existing automatic root from 1.2.6 is not evidence of user confirmation.
// Keep its local history intact, but never silently resume crawling it.
export function isTrustedSource(source: SourceRecord, config: AppConfig): boolean {
  if (source.type === "canvas") return true;
  if (!source.manual || !["ntnu_wiki", "ntnu_course_site"].includes(source.type)) return false;
  try {
    return validateManualSource(source.rootUrl, config) === source.canonicalUrl;
  } catch {
    return false;
  }
}

export function sourceFromManualConfig(
  database: StudyDatabase,
  course: CourseRecord,
  source: CourseSourceConfig,
  config: AppConfig
): SourceRecord {
  const canonicalUrl = validateManualSource(source.root, config);
  const inferred = inferCourseScope(canonicalUrl);
  const { hostname, pathname } = new URL(canonicalUrl);
  const wiki = hostname === "wiki.math.ntnu.no";
  const catalogue = hostname === "www.ntnu.no" && pathname.startsWith("/studier/emner/");
  const configuredPrefixes = source.allowedPathPrefixes ?? inferred.allowedPathPrefixes;
  const prefixes = wiki
    ? [...new Set(configuredPrefixes.flatMap((prefix) => [prefix, prefix.startsWith("/_media/") ? prefix : "/_media" + prefix]))]
    : configuredPrefixes;
  return database.upsertSource({
    courseId: course.id,
    type: wiki ? "ntnu_wiki" : "ntnu_course_site",
    authority: "informational",
    title: wiki ? "NTNU Math Wiki" : hostname,
    rootUrl: canonicalUrl,
    canonicalUrl,
    allowedHosts: inferred.allowedHosts,
    allowedPathPrefixes: catalogue ? [pathname] : prefixes,
    includePatterns: source.includePatterns,
    excludePatterns: source.excludePatterns,
    maxDepth: catalogue ? 0 : source.maxDepth ?? config.websiteMaxDepth,
    maxPages: catalogue ? 1 : source.maxPages ?? config.websiteMaxPages,
    manual: true
  });
}

export function discoverCourseLinks(
  database: StudyDatabase,
  config: AppConfig,
  course: CourseRecord,
  fromDocumentId: string,
  links: ExtractedLink[]
): SourceRecord[] {
  // A Canvas link can point to another term or course. Record evidence only.
  const confirmed = database.listSources(course.id).filter(source => source.manual && isTrustedSource(source, config));
  const matched = new Set<SourceRecord>();
  const graphLinks = links.flatMap(link => {
    const url = canonicalizeUrl(link.canonicalUrl);
    if (!url) return [];
    const classification = classifyExternalLink(url, config.websiteAllowlist);
    const source = confirmed.find(item => isAllowedByPolicy(url, item));
    if (source) matched.add(source);
    return [{
      url, canonicalUrl: url, text: link.text, classification: classification.type,
      isCourseLocal: Boolean(source), toSourceId: source?.id ?? null
    }];
  });
  database.replaceLinks(course.id, fromDocumentId, graphLinks);
  return [...matched];
}

interface Suggestion {
  url: string;
  type: string;
  fromDocumentId?: string;
  fromCatalogueUrl?: string;
  reason: string;
}

export async function lookupCourseSources(
  database: StudyDatabase,
  course: { id: number | null; code: string; term: string | null },
  config: AppConfig,
  checkCatalogue = false
) {
  const suggestions = new Map<string, Suggestion>();
  const confirmed = course.id == null ? [] : database.listSources(course.id).filter(source => isTrustedSource(source, config));
  const consider = (candidate: string, evidence: Omit<Suggestion, "url" | "type">) => {
    let url: string;
    try { url = validateManualSource(candidate, config); } catch { return; }
    if (suggestions.has(url) || confirmed.some(source => source.manual && isAllowedByPolicy(url, source))) return;
    const { type } = classifyExternalLink(url, config.websiteAllowlist);
    suggestions.set(url, { url, type, ...evidence });
  };
  const catalogue = checkCatalogue
    ? await (await import("./web/catalogue.js")).checkCataloguePage(course.code, config.websiteAllowlist)
    : { status: "not_checked", message: "Enable check_catalogue to send the course code to the public NTNU catalogue." };
  if (catalogue.status === "verified" && "rootUrl" in catalogue) {
    for (const url of catalogue.linkedPages) {
      consider(url, { fromCatalogueUrl: catalogue.rootUrl, reason: "Linked by the catalogue. Confirm the course and semester." });
    }
  }
  const links = database.raw.prepare(
    "SELECT l.canonical_url, l.from_document_id FROM links l JOIN documents d ON d.id=l.from_document_id " +
    "WHERE l.course_id=? AND d.course_id=l.course_id AND d.kind LIKE 'canvas%' AND d.removed_at IS NULL " +
    "AND l.classification IN ('ntnu_wiki','ntnu_course_site') ORDER BY l.id DESC"
  ).all(course.id);
  for (const row of links) {
    consider(String(row.canonical_url), { fromDocumentId: String(row.from_document_id), reason: "Linked from cached Canvas content. Confirm the course and semester." });
    if (suggestions.size >= 25) break;
  }
  return { course: course.code, term: course.term, cachedCourse: course.id != null, catalogue, suggestions: [...suggestions.values()], confirmationRequired: true };
}
