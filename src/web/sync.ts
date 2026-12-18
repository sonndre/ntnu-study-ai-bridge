import path from "node:path";
import { mkdir, stat, writeFile } from "node:fs/promises";
import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import type { StudyDatabase } from "../database.js";
import type { AppPaths } from "../paths.js";
import type { CourseRecord, CourseSyncSummary, CrawlPolicy, ExtractedLink, SourceRecord } from "../types.js";
import { semanticChunks } from "../content/chunk.js";
import { fileExtractionVersion } from "../content/files.js";
import { extractFileTextIsolated as extractFileText } from "../content/isolated-files.js";
import { extractDeadlines } from "../content/deadline.js";
import { HTML_EXTRACTION_VERSION } from "../content/html.js";
import { extractSchedule } from "../content/schedule.js";
import { LocalDocumentStore } from "../storage.js";
import { nowIso, sanitizeFilename, sha256, stableId } from "../utils.js";
import { classifyExternalLink } from "./classify.js";
import { BoundedCrawler, StaticReadOnlyClient, limitedBytes } from "./crawler.js";
import { canonicalizeUrl, isAllowedByPolicy } from "./url.js";

type Row = Record<string, unknown>;

function policyFromSource(source: SourceRecord): CrawlPolicy {
  return {
    rootUrl: source.rootUrl,
    allowedHosts: source.allowedHosts,
    allowedPathPrefixes: source.allowedPathPrefixes,
    maxDepth: source.maxDepth,
    maxPages: source.maxPages,
    includePatterns: source.includePatterns,
    excludePatterns: source.excludePatterns
  };
}

function fileNameFromResponse(url: string, contentDisposition: string | null): string {
  const encoded = contentDisposition?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plain = contentDisposition?.match(/filename=["']?([^"';]+)["']?/i)?.[1];
  const candidate = encoded ? decodeURIComponent(encoded) : plain ?? decodeURIComponent(new URL(url).pathname.split("/").at(-1) || "download");
  return sanitizeFilename(candidate, "download");
}

function normalizedTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : value.slice(0, 200);
}

function metadataObject(value: unknown): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export class WebsiteSyncEngine {
  private readonly http: StaticReadOnlyClient;
  private readonly crawler: BoundedCrawler;
  private readonly store: LocalDocumentStore;

  constructor(
    private readonly database: StudyDatabase,
    private readonly config: AppConfig,
    private readonly paths: AppPaths,
    private readonly logger?: Logger
  ) {
    this.http = new StaticReadOnlyClient(logger);
    this.crawler = new BoundedCrawler(this.http, logger);
    this.store = new LocalDocumentStore(paths, database);
  }

  async syncSource(course: CourseRecord, source: SourceRecord, syncRunId: string, downloadFiles: boolean, courseSummary: CourseSyncSummary): Promise<void> {
    const policy = policyFromSource(source);
    const downloaded = new Set<string>();
    const knownDocuments = this.database.listDocuments(course.id, source.type).filter((document) => document.sourceId === source.id && document.canonicalUrl);
    const byUrl = new Map(knownDocuments.map(document => [document.canonicalUrl, document]));
    const sourceKey = source.type === "ntnu_wiki" ? "wikiPages" : "websitePages";
    const crawl = await this.crawler.crawl(policy, {
      seedUrls: knownDocuments.map((document) => ({
        url: document.canonicalUrl!,
        depth: typeof document.metadata.depth === "number" ? document.metadata.depth : 1
      })),
      conditionalHeaders: (canonicalUrl) => {
        const existing = byUrl.get(canonicalUrl);
        // A 304 has no anchors. Revisit pages with files when downloads are
        // enabled, including after a metadata-only first sync.
        if (existing && downloadFiles && this.config.downloadFiles && this.database.raw.prepare(
          "SELECT 1 FROM links WHERE from_document_id=? AND classification='website_file' LIMIT 1"
        ).get(existing.id)) return {};
        // Extraction rules are versioned. Omitting conditional headers once
        // makes old cached pages pass through the improved title/script/date
        // normalization even when the upstream content itself did not change.
        if (Number(existing?.metadata.htmlExtractionVersion ?? 0) < HTML_EXTRACTION_VERSION) return {};
        return {
          etag: typeof existing?.metadata.etag === "string" ? existing.metadata.etag : null,
          lastModified: typeof existing?.metadata.lastModified === "string" ? existing.metadata.lastModified : null
        };
      },
      onPage: async (result) => {
        this.database.syncProgress(syncRunId, "website_page", { course: course.code, url: result.url });
        if (result.notModified || !result.page) return;
        const page = result.page;
        const kind = source.type;
        const document = await this.store.saveDocument(
          course,
          {
            courseId: course.id,
            sourceId: source.id,
            externalId: page.canonicalUrl,
            kind,
            authority: source.authority,
            title: page.title,
            url: result.url,
            canonicalUrl: page.canonicalUrl,
            content: page.markdown,
            mimeType: "text/markdown",
            sourceUpdatedAt: normalizedTimestamp(result.lastModified ?? page.sourceUpdatedAt),
            metadata: {
              headings: page.headings,
              headingSource: page.headingSource,
              etag: result.etag,
              lastModified: result.lastModified,
              pageModifiedAt: page.sourceUpdatedAt,
              htmlExtractionVersion: HTML_EXTRACTION_VERSION,
              depth: result.depth,
              sourceRoot: source.rootUrl
            }
          },
          semanticChunks(page.markdown),
          {
            relativePath: path.join(source.type === "ntnu_wiki" ? "wiki" : "web-pages", `${sanitizeFilename(page.title, "page")}-${sha256(page.canonicalUrl).slice(0, 10)}.md`),
            rawHtml: result.rawHtml,
            syncRunId
          }
        );
        if (document.change === "added") courseSummary.changes.added += 1;
        if (document.change === "updated") courseSummary.changes.updated += 1;
        this.replacePageLinks(course, source, document.record.id, page.links, policy);
        this.replaceSchedule(course, document.record.id, page, syncRunId);
      },
      onFile: async (link, foundOnUrl) => {
        if (!downloadFiles || !this.config.downloadFiles || downloaded.has(link.canonicalUrl)) return;
        downloaded.add(link.canonicalUrl);
        try {
          await this.downloadFile(course, source, policy, link, foundOnUrl, syncRunId, courseSummary);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          courseSummary.warnings.push({ course: course.code, source: source.title, message: `${link.canonicalUrl}: ${message}` });
          this.logger?.warn({ course: course.code, error: message }, "website file failed; continuing source sync");
        }
      }
    });
    courseSummary.websites[sourceKey] = (courseSummary.websites[sourceKey] ?? 0) + crawl.pages + crawl.notModified;
    courseSummary.websites.files = (courseSummary.websites.files ?? 0) + crawl.files;
    for (const error of crawl.errors) {
      courseSummary.warnings.push({ course: course.code, source: source.title, message: `${error.url}: ${error.error}` });
      if (/HTTP (?:404|410)\b/.test(error.error)) {
        const canonical = canonicalizeUrl(error.url);
        const document = canonical ? knownDocuments.find((item) => item.canonicalUrl === canonical) : undefined;
        if (document && !document.removedAt) {
          this.database.raw.prepare("UPDATE documents SET removed_at=?,updated_at=? WHERE id=?").run(nowIso(), nowIso(), document.id);
          this.database.recordChange({ courseId: course.id, sourceId: source.id, documentId: document.id, entityType: "document", entityId: document.id, changeType: "removed_or_inaccessible", title: document.title, before: { url: document.url }, after: { status: error.error }, syncRunId });
          courseSummary.changes.removed += 1;
        }
      }
    }
    if (!crawl.errors.length && (crawl.pages || crawl.notModified)) {
      this.database.markSourceSynced(source.id);
    } else if (!crawl.errors.length) {
      courseSummary.warnings.push({ course: course.code, source: source.title, message: "No readable pages. Verify the URL, access and crawl policy." });
    }
    this.logger?.info({ course: course.code, source: source.rootUrl, ...crawl }, "course website sync completed");
  }

  private replacePageLinks(course: CourseRecord, source: SourceRecord, documentId: string, links: ExtractedLink[], policy: CrawlPolicy): void {
    this.database.replaceLinks(
      course.id,
      documentId,
      links.map((link) => {
        const classification = classifyExternalLink(link.canonicalUrl, this.config.websiteAllowlist);
        return {
          url: link.url,
          canonicalUrl: link.canonicalUrl,
          text: link.text,
          classification: classification.type,
          isCourseLocal: isAllowedByPolicy(link.canonicalUrl, policy),
          toSourceId: isAllowedByPolicy(link.canonicalUrl, policy) ? source.id : null
        };
      })
    );
  }

  private replaceSchedule(course: CourseRecord, documentId: string, page: Parameters<typeof extractSchedule>[0], syncRunId: string): void {
    const entries = extractSchedule(page, this.config.timezone);
    const deadlines = extractDeadlines(page, this.config.timezone, course.code);
    const existingDeadlines = new Map((this.database.raw.prepare("SELECT id,title,due_at,date_text FROM deadlines WHERE document_id=? AND source_type='course_webpage'").all(documentId) as Row[]).map((row) => [String(row.id), row]));
    this.database.transaction(() => {
      this.database.raw.prepare("DELETE FROM schedule_entries WHERE document_id=?").run(documentId);
      this.database.raw.prepare("DELETE FROM deadlines WHERE document_id=? AND source_type='course_webpage'").run(documentId);
      entries.forEach((entry, index) => {
        const id = stableId("schedule", documentId, index, entry.week, entry.dateText, entry.topic);
        this.database.raw.prepare(`
          INSERT INTO schedule_entries(id,course_id,document_id,week,date_text,starts_at,topic,lecture,exercise,material,deadline_text,raw_json)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(id, course.id, documentId, entry.week, entry.dateText, entry.startsAt, entry.topic, entry.lecture, entry.exercise, entry.material, entry.deadlineText, JSON.stringify(entry.raw));
      });
      deadlines.forEach((deadline) => {
        const id = stableId("deadline", documentId, deadline.key);
        this.database.raw.prepare(`
          INSERT INTO deadlines(id,course_id,document_id,title,due_at,date_text,source_type,confidence,url,updated_at,extraction_method)
          SELECT ?,?,?,?,?,?,'course_webpage','informational',url,?,? FROM documents WHERE id=?
        `).run(id, course.id, documentId, deadline.title, deadline.dueAt, deadline.dateText, nowIso(), deadline.extractionMethod, documentId);
        const before = existingDeadlines.get(id);
        if (!before || String(before.due_at) !== deadline.dueAt || String(before.title) !== deadline.title) {
          this.database.recordChange({
            courseId: course.id,
            documentId,
            entityType: "deadline",
            entityId: id,
            changeType: before ? "deadline_changed" : "new",
            title: deadline.title,
            before: before ?? null,
            after: { dueAt: deadline.dueAt, dateText: deadline.dateText },
            syncRunId
          });
        }
        existingDeadlines.delete(id);
      });
      for (const [id, before] of existingDeadlines) {
        this.database.recordChange({ courseId: course.id, documentId, entityType: "deadline", entityId: id, changeType: "removed_or_inaccessible", title: String(before.title), before, after: null, syncRunId });
      }
    });
    if (entries.length || deadlines.length) this.logger?.debug({ course: course.code, documentId, entries: entries.length, deadlines: deadlines.length, syncRunId }, "structured course schedule and deadlines extracted");
  }

  private async downloadFile(
    course: CourseRecord,
    source: SourceRecord,
    policy: CrawlPolicy,
    link: ExtractedLink,
    foundOnUrl: string,
    syncRunId: string,
    summary: CourseSyncSummary
  ): Promise<void> {
    if (!isAllowedByPolicy(link.canonicalUrl, policy)) throw new Error("File is outside configured course scope");
    const fileId = stableId("file", source.id, link.canonicalUrl);
    const existing = this.database.raw.prepare("SELECT * FROM files WHERE id=?").get(fileId) as Row | undefined;
    const existingMetadata = metadataObject(existing?.metadata_json);
    const extractionVersion = fileExtractionVersion(String(existing?.name ?? new URL(link.url).pathname));
    const needsExtractionUpgrade = Number(existingMetadata.extractionVersion ?? 0) < extractionVersion;
    const headers: Record<string, string> = {};
    if (!needsExtractionUpgrade && existing?.etag) headers["if-none-match"] = String(existing.etag);
    if (!needsExtractionUpgrade && existing?.source_updated_at) headers["if-modified-since"] = String(existing.source_updated_at);
    this.database.syncProgress(syncRunId, "downloading_file", { course: course.code, url: link.canonicalUrl });
    const response = await this.http.request(link.canonicalUrl, { headers });
    if (response.status === 304) {
      if (existing?.unreadable_reason) summary.warnings.push({ course: course.code, source: source.title, message: `${existing.name}: ${existing.unreadable_reason}` });
      if (existing && Number(existing.size ?? 0) <= 0 && existing.local_path) {
        try {
          const local = await stat(String(existing.local_path));
          if (local.size > 0) this.database.raw.prepare("UPDATE files SET size=?,updated_at=? WHERE id=?").run(local.size, nowIso(), fileId);
        } catch {
          // A later non-conditional download will repair a missing local file.
        }
      }
      return;
    }
    if (!response.ok || (response.url && !isAllowedByPolicy(response.url, policy))) {
      await response.body?.cancel();
      throw new Error(`File unavailable or redirect blocked (HTTP ${response.status})`);
    }
    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "application/octet-stream";
    if (/html/i.test(mimeType) || /\b(noindex|none)\b/i.test(response.headers.get("x-robots-tag") ?? "")) {
      await response.body?.cancel();
      throw new Error("Cannot index a login page, HTML or protected response as a file");
    }
    const data = await limitedBytes(response, this.config.maxDownloadBytes);
    // PDF.js may transfer and detach the Uint8Array backing buffer. Capture the
    // network size before extraction so PDF rows do not get persisted as zero.
    const downloadedSize = data.byteLength;
    const name = fileNameFromResponse(response.url || link.canonicalUrl, response.headers.get("content-disposition"));
    const directory = path.join(this.store.courseDirectory(course), "files", source.type === "ntnu_wiki" ? "wiki" : "website");
    await mkdir(directory, { recursive: true });
    // Never grant a downloaded script or shortcut its active extension on disk.
    const localPath = path.join(directory, `${sha256(link.canonicalUrl).slice(0, 10)}-${name}.bin`);
    await writeFile(localPath, data);
    const contentHash = sha256(data);
    this.database.syncProgress(syncRunId, "extracting_file", { course: course.code, file: name, url: link.canonicalUrl });
    const extraction = await extractFileText(name, data, mimeType);
    if (extraction.unreadableReason) {
      summary.warnings.push({ course: course.code, source: source.title, message: `${name}: ${extraction.unreadableReason}` });
      this.logger?.warn({ course: course.code, file: name, error: extraction.unreadableReason }, "website file extraction failed; continuing sync");
    }
    // A failed re-extraction must not unlink already indexed text.
    let documentId: string | null = existing?.extracted_document_id == null ? null : String(existing.extracted_document_id);
    if (extraction.text.trim()) {
      const document = await this.store.saveDocument(
        course,
        {
          courseId: course.id, sourceId: source.id, externalId: `file:${link.canonicalUrl}`, kind: "website_file",
          authority: source.authority, title: name, url: link.canonicalUrl, canonicalUrl: link.canonicalUrl,
          content: extraction.text, mimeType, localPath, sourceUpdatedAt: normalizedTimestamp(response.headers.get("last-modified")),
          metadata: { foundOnUrl, extraction: extraction.metadata, unit: extraction.unit, extractionVersion, sourceContentHash: contentHash }
        },
        semanticChunks(extraction.text),
        { relativePath: path.join("extracted", `${sha256(link.canonicalUrl).slice(0, 10)}-${name}.md`), syncRunId, recordChanges: !existing || existing.content_hash !== contentHash }
      );
      documentId = document.record.id;
      if (document.change === "added") summary.changes.added += 1;
      if (document.change === "updated") summary.changes.updated += 1;
    }
    this.database.raw.prepare(`
      INSERT INTO files(id,course_id,source_id,external_id,name,display_name,mime_type,size,source_url,found_on_url,source_updated_at,etag,content_hash,local_path,extracted_document_id,unreadable_reason,metadata_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,external_id) DO UPDATE SET name=excluded.name,display_name=excluded.display_name,
      mime_type=excluded.mime_type,size=excluded.size,source_url=excluded.source_url,found_on_url=excluded.found_on_url,source_updated_at=excluded.source_updated_at,
      etag=excluded.etag,content_hash=excluded.content_hash,local_path=excluded.local_path,extracted_document_id=excluded.extracted_document_id,
      unreadable_reason=excluded.unreadable_reason,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at
    `).run(fileId, course.id, source.id, link.canonicalUrl, name, link.text || name, mimeType, downloadedSize, link.canonicalUrl, foundOnUrl,
      normalizedTimestamp(response.headers.get("last-modified")), response.headers.get("etag"), contentHash, localPath, documentId, extraction.unreadableReason,
      JSON.stringify({ finalUrl: response.url, extractionVersion }), existing?.created_at == null ? nowIso() : String(existing.created_at), nowIso());
    if (!existing) this.database.recordChange({ courseId: course.id, sourceId: source.id, documentId, entityType: "file", entityId: fileId, changeType: "new", title: name, after: { contentHash, foundOnUrl, url: link.canonicalUrl, documentKind: "website_file", size: downloadedSize }, syncRunId });
    else if (String(existing.content_hash ?? "") !== contentHash) this.database.recordChange({ courseId: course.id, sourceId: source.id, documentId, entityType: "file", entityId: fileId, changeType: "changed", title: name, before: { contentHash: existing.content_hash }, after: { contentHash, url: link.canonicalUrl, documentKind: "website_file", size: downloadedSize }, syncRunId });
  }
}
