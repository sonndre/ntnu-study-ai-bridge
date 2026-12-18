import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import type { StudyDatabase } from "../database.js";
import type { AppPaths } from "../paths.js";
import type { CourseRecord, CourseState, CourseSyncSummary, ExtractedLink, SourceRecord } from "../types.js";
import { extractHtml } from "../content/html.js";
import { semanticChunks } from "../content/chunk.js";
import { fileExtractionVersion } from "../content/files.js";
import { equivalentTimestamp, fileContentChanged } from "../content/file-changes.js";
import { extractFileTextIsolated as extractFileText } from "../content/isolated-files.js";
import { extractDeadlines } from "../content/deadline.js";
import { discoverCourseLinks } from "../sources.js";
import { LocalDocumentStore } from "../storage.js";
import { nowIso, osloDateTime, sanitizeFilename, sha256, stableId, toUtcIso } from "../utils.js";
import { canonicalizeUrl } from "../web/url.js";
import { CanvasAuthenticationError, CanvasError, CanvasNetworkError, CanvasRateLimitError } from "./errors.js";
import { CanvasReadOnlyClient, sortCanvasModuleItems, sortCanvasModules } from "./client.js";
import { hasCanvasContent } from "./freshness.js";

type CanvasObject = Record<string, unknown>;

function text(value: unknown): string {
  return value == null ? "" : String(value);
}

function nullable(value: unknown): string | null {
  return value == null || value === "" ? null : String(value);
}

function safeUrl(value: unknown): string | null {
  return typeof value === "string" ? canonicalizeUrl(value) : null;
}

function numeric(value: unknown): number | null {
  return typeof value === "number" ? value : value == null ? null : Number(value);
}

export function normalizeCourseCode(courseCode: string, name = ""): string {
  const code = courseCode.trim().normalize("NFC").toUpperCase();
  // Underscores are common separators. Avoid matching part of a longer code or
  // choosing one code from a cross-listed course.
  for (const value of [code, name.normalize("NFC").toUpperCase()]) {
    const matches = new Set((value.match(/(?<![\p{L}\d])[A-ZÆØÅ]{2,5}\d{4}(?![\p{L}\d])/gu) ?? [])
      .filter(item => !/^(HØST|VÅR|FALL|AUTUMN|SPRING)\d{4}$/.test(item)));
    if (matches.size === 1) return [...matches][0]!;
    if (matches.size > 1) break;
  }
  return code || `CANVAS-${sha256(name).slice(0, 8)}`;
}

function canvasIdOf(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9]\d{0,19}$/.test(value)) return value;
  throw new CanvasError("Canvas returned a missing or invalid ID. Retry the refresh.");
}

function courseDates(course: CanvasObject) {
  const term = course.term as CanvasObject | undefined;
  const date = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
  return {
    startAt: date(course.start_at) ?? date(term?.start_at),
    endAt: date(course.end_at) ?? date(term?.end_at)
  };
}

export function classifyCanvasCourse(course: CanvasObject, now = new Date()): CourseState {
  if (course.concluded === true || course.workflow_state === "completed") return "previous";
  const enrollments = Array.isArray(course.enrollments) ? (course.enrollments as CanvasObject[]) : [];
  if (enrollments.length && enrollments.every(e => /^(completed|concluded)$/i.test(text(e?.enrollment_state ?? e?.workflow_state)))) return "previous";
  const { startAt, endAt } = courseDates(course);
  if (startAt && endAt && Date.parse(endAt) < Date.parse(startAt)) return "unknown";
  if (endAt && Date.parse(endAt) <= now.getTime()) return "previous";
  if (startAt && Date.parse(startAt) > now.getTime()) return "upcoming";
  if (course.access_restricted_by_date === true || (!startAt && !endAt)) return "unknown";
  return "current";
}

function rethrowIfDisconnected(error: unknown): void {
  if (error instanceof CanvasAuthenticationError || error instanceof CanvasNetworkError || error instanceof CanvasRateLimitError) throw error;
}

function htmlAsMarkdown(html: string, url: string): ReturnType<typeof extractHtml> {
  if (!html.trim()) return { title: "", markdown: "", headings: [], links: [], tables: [], canonicalUrl: url, sourceUpdatedAt: null, robots: { noindex: false, nofollow: false } };
  return extractHtml(`<html><body><main>${html}</main></body></html>`, url);
}

function selectedHash(value: unknown): string {
  return sha256(JSON.stringify(value));
}

function shouldDownloadFile(name: string, mimeType: string): boolean {
  const extension = path.extname(name).toLowerCase();
  return [
    ".pdf", ".ppt", ".pptx", ".doc", ".docx", ".xls", ".xlsx", ".csv", ".tsv", ".txt", ".md", ".rtf",
    ".zip", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".py", ".java", ".c", ".cpp", ".h", ".hpp",
    ".js", ".ts", ".json", ".xml", ".yaml", ".yml", ".tex", ".ipynb"
  ].includes(extension) || mimeType.startsWith("text/") || mimeType.includes("pdf") || mimeType.includes("officedocument");
}

function canvasFilename(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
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

export class CanvasSyncEngine {
  private readonly store: LocalDocumentStore;

  constructor(
    private readonly client: CanvasReadOnlyClient,
    private readonly database: StudyDatabase,
    private readonly config: AppConfig,
    private readonly paths: AppPaths,
    private readonly logger?: Logger
  ) {
    this.store = new LocalDocumentStore(paths, database);
  }

  async discoverCourses(): Promise<CourseRecord[]> {
    const query = "/api/v1/courses?per_page=100&include[]=term&include[]=concluded&state[]=available&state[]=completed";
    const rawCourses = await this.client.paginate<CanvasObject>(query);
    const byId = new Map<string, CanvasObject>();
    for (const raw of rawCourses) {
      const id = canvasIdOf(raw?.id);
      if (raw.name != null && typeof raw.name !== "string" || raw.course_code != null && typeof raw.course_code !== "string") {
        throw new CanvasError("Canvas returned malformed course details. Retry the refresh.");
      }
      byId.set(id, { ...byId.get(id), ...raw });
    }
    return this.database.transaction(() => {
      const known = new Map(this.database.listCourses(true).map(course => [course.canvasId, course]));
      const courses = [...byId].map(([canvasId, raw]) => {
        // A date-restricted course may contain little more than its ID.
        const previous = known.get(canvasId);
        const name = text(raw.name).trim();
        const code = text(raw.course_code).trim();
        const term = raw.term as CanvasObject | undefined;
        return this.database.upsertCourse({
          canvasId,
          code: name || code ? normalizeCourseCode(code, name) : previous?.code ?? "CANVAS-" + canvasId,
          name: name || previous?.name || code || "Canvas course " + canvasId,
          term: nullable(term?.name) ?? (raw.access_restricted_by_date ? previous?.term : null),
          state: classifyCanvasCourse(raw),
          ...courseDates(raw),
          canvasUrl: new URL("/courses/" + canvasId, this.config.canvasBaseUrl).href,
          defaultView: nullable(raw.default_view),
          raw: { access_restricted_by_date: raw.access_restricted_by_date === true }
        });
      });
      this.database.setMeta("canvas_roster", JSON.stringify({ checkedAt: nowIso(), ids: courses.map(course => course.canvasId) }));
      return courses;
    });
  }

  async syncCourse(course: CourseRecord, syncRunId: string, downloadFiles: boolean): Promise<{ summary: CourseSyncSummary; discoveredSources: SourceRecord[] }> {
    if (!course.canvasId) throw new Error(`Course ${course.code} is not linked to Canvas`);
    const summary: CourseSyncSummary = {
      course: course.code,
      canvasRefresh: null,
      canvas: { overview: 0, pages: 0, modules: 0, moduleItems: 0, assignments: 0, announcements: 0, discussions: 0, files: 0 },
      websites: {},
      changes: { added: 0, updated: 0, removed: 0 },
      warnings: []
    };
    canvasIdOf(course.canvasId);
    if (metadataObject(course.rawJson).access_restricted_by_date === true) {
      summary.warnings.push({ course: course.code, source: "Canvas", message: "Access restricted by Canvas course dates. Refresh courses when access opens." });
      return { summary, discoveredSources: [] };
    }
    const source = this.database.upsertSource({
      courseId: course.id,
      type: "canvas",
      authority: "authoritative",
      title: "Canvas",
      rootUrl: course.canvasUrl!,
      canonicalUrl: course.canvasUrl!,
      allowedHosts: [new URL(this.config.canvasBaseUrl).hostname],
      allowedPathPrefixes: [`/courses/${course.canvasId}`],
      maxDepth: 0,
      maxPages: 1
    });
    const discoveredSources: SourceRecord[] = [];
    const safe = async <T>(label: string, action: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await action();
      } catch (error) {
        rethrowIfDisconnected(error);
        const message = error instanceof Error ? error.message : String(error);
        summary.warnings.push({ course: course.code, source: "Canvas", message: `${label}: ${message}` });
        this.logger?.warn({ course: course.code, operation: label, error: message }, "Canvas component failed; continuing course sync");
        return fallback;
      }
    };

    await safe("course overview", () => this.syncOverview(course, source, syncRunId, summary, discoveredSources), undefined);
    await safe("front page", () => this.syncFrontPage(course, source, syncRunId, summary, discoveredSources), undefined);
    const modules = await safe("modules", () => this.syncModules(course, source, syncRunId, summary, discoveredSources), [] as CanvasObject[]);
    await safe("Canvas pages", () => this.syncPages(course, source, syncRunId, summary, discoveredSources), undefined);
    await safe("assignments", () => this.syncAssignments(course, source, syncRunId, summary, discoveredSources), undefined);
    await safe("announcements", () => this.syncTopics(course, source, syncRunId, summary, discoveredSources, true), undefined);
    await safe("discussions", () => this.syncTopics(course, source, syncRunId, summary, discoveredSources, false), undefined);
    await safe("navigation tabs", () => this.syncTabs(course, source, syncRunId, discoveredSources), undefined);
    await safe("files", () => this.syncFiles(course, source, syncRunId, summary, downloadFiles), undefined);

    // Keep the stored full-success clocks separate from partial run evidence.
    const at = nowIso();
    if (!summary.warnings.length) {
      this.database.transaction(() => {
        this.database.raw.prepare("UPDATE sources SET last_synced_at=?,updated_at=? WHERE id=?").run(at, at, source.id);
        this.database.raw.prepare("UPDATE courses SET last_synced_at=?,updated_at=? WHERE id=?").run(at, at, course.id);
      });
      summary.canvasRefresh = { at, status: "complete" };
    } else if (hasCanvasContent(summary.canvas)) {
      summary.canvasRefresh = { at, status: "partial" };
    }
    this.logger?.info({ course: course.code, modules: modules.length, warnings: summary.warnings.length }, "Canvas course sync completed");
    return { summary, discoveredSources: [...new Map(discoveredSources.map((item) => [item.id, item])).values()] };
  }

  private trackChange(summary: CourseSyncSummary, change: "added" | "updated" | "unchanged"): void {
    if (change === "added") summary.changes.added += 1;
    if (change === "updated") summary.changes.updated += 1;
  }

  private async saveHtmlDocument(
    course: CourseRecord,
    source: SourceRecord,
    input: { externalId: string; kind: string; authority: "authoritative" | "official_course_material"; title: string; html: string; url: string; sourceUpdatedAt?: string | null; relativePath: string; metadata?: Record<string, unknown> },
    syncRunId: string,
    summary?: CourseSyncSummary,
    discovered?: SourceRecord[]
  ): Promise<string> {
    const extracted = htmlAsMarkdown(input.html, input.url);
    extracted.sourceUpdatedAt = input.sourceUpdatedAt ?? extracted.sourceUpdatedAt;
    const content = extracted.markdown || `# ${input.title}`;
    const result = await this.store.saveDocument(
      course,
      {
        courseId: course.id, sourceId: source.id, externalId: input.externalId, kind: input.kind, authority: input.authority,
        title: input.title, url: input.url, canonicalUrl: canonicalizeUrl(input.url) ?? input.url, content,
        mimeType: "text/markdown", sourceUpdatedAt: input.sourceUpdatedAt ?? null,
        metadata: { headings: extracted.headings, ...input.metadata }
      },
      semanticChunks(content),
      { relativePath: input.relativePath, rawHtml: input.html, syncRunId }
    );
    if (summary) this.trackChange(summary, result.change);
    if (discovered) discovered.push(...discoverCourseLinks(this.database, this.config, course, result.record.id, extracted.links));
    this.replaceDocumentDeadlines(course, result.record.id, extracted, input.kind, syncRunId);
    return result.record.id;
  }

  private replaceDocumentDeadlines(
    course: CourseRecord,
    documentId: string,
    page: ReturnType<typeof extractHtml>,
    sourceType: string,
    syncRunId: string
  ): void {
    const deadlines = extractDeadlines(page, this.config.timezone, course.code);
    const existing = new Map((this.database.raw.prepare("SELECT id,title,due_at,date_text FROM deadlines WHERE document_id=? AND source_type=?").all(documentId, sourceType) as CanvasObject[])
      .map((row) => [text(row.id), row]));
    this.database.transaction(() => {
      this.database.raw.prepare("DELETE FROM deadlines WHERE document_id=? AND source_type=?").run(documentId, sourceType);
      for (const deadline of deadlines) {
        const id = stableId("deadline", documentId, deadline.key);
        const title = deadline.title;
        this.database.raw.prepare(`
          INSERT INTO deadlines(id,course_id,document_id,title,due_at,date_text,source_type,confidence,url,updated_at,extraction_method)
          SELECT ?,?,?,?,?,?,?,'authoritative',url,?,? FROM documents WHERE id=?
        `).run(id, course.id, documentId, title, deadline.dueAt, deadline.dateText, sourceType, nowIso(), deadline.extractionMethod, documentId);
        const before = existing.get(id);
        if (!before || nullable(before.due_at) !== deadline.dueAt || text(before.title) !== title) {
          this.database.recordChange({
            courseId: course.id,
            documentId,
            entityType: "deadline",
            entityId: id,
            changeType: before ? "deadline_changed" : "new",
            title,
            before: before ? { title: before.title, dueAt: before.due_at, dateText: before.date_text } : null,
            after: { title, dueAt: deadline.dueAt, dateText: deadline.dateText },
            syncRunId
          });
        }
        existing.delete(id);
      }
      for (const [id, before] of existing) {
        this.database.recordChange({
          courseId: course.id,
          documentId,
          entityType: "deadline",
          entityId: id,
          changeType: "removed_or_inaccessible",
          title: text(before.title),
          before: { title: before.title, dueAt: before.due_at, dateText: before.date_text },
          after: null,
          syncRunId
        });
      }
    });
  }

  private async syncOverview(course: CourseRecord, source: SourceRecord, syncRunId: string, summary: CourseSyncSummary, discovered: SourceRecord[]): Promise<void> {
    const response = await this.client.requestJson<CanvasObject>(`/api/v1/courses/${course.canvasId}?include[]=term&include[]=syllabus_body&include[]=concluded`);
    const raw = response.data;
    const markdown = [
      `# ${text(raw.name) || course.name}`,
      "",
      `- Course code: ${text(raw.course_code) || course.code}`,
      `- Canvas ID: ${course.canvasId}`,
      `- Term: ${raw.term && typeof raw.term === "object" ? text((raw.term as CanvasObject).name) : course.term ?? "Unknown"}`,
      `- Default view: ${text(raw.default_view) || "Unknown"}`,
      `- Canvas: ${course.canvasUrl}`
    ].join("\n");
    const result = await this.store.saveDocument(
      course,
      { courseId: course.id, sourceId: source.id, externalId: `course:${course.canvasId}`, kind: "canvas", authority: "authoritative", title: `${course.code} course overview`, url: course.canvasUrl, canonicalUrl: course.canvasUrl, content: markdown, mimeType: "text/markdown" },
      semanticChunks(markdown),
      { relativePath: "overview.md", syncRunId }
    );
    this.trackChange(summary, result.change);
    summary.canvas.overview = 1;
    const syllabus = text(raw.syllabus_body);
    if (syllabus) {
      await this.saveHtmlDocument(course, source, {
        externalId: `syllabus:${course.canvasId}`, kind: "canvas_page", authority: "authoritative", title: `${course.code} syllabus`,
        html: syllabus, url: `${course.canvasUrl}/assignments/syllabus`, sourceUpdatedAt: nullable(raw.updated_at), relativePath: "syllabus.md"
      }, syncRunId, summary, discovered);
    }
  }

  private async syncFrontPage(course: CourseRecord, source: SourceRecord, syncRunId: string, summary: CourseSyncSummary, discovered: SourceRecord[]): Promise<void> {
    let response;
    try {
      response = await this.client.requestJson<CanvasObject>(`/api/v1/courses/${course.canvasId}/front_page`);
    } catch (error) {
      if (error instanceof CanvasError && error.status === 404) return;
      throw error;
    }
    await this.saveHtmlDocument(course, source, {
      externalId: `front_page:${course.canvasId}`, kind: "canvas_page", authority: "authoritative", title: text(response.data.title) || `${course.code} front page`,
      html: text(response.data.body), url: safeUrl(response.data.html_url) || course.canvasUrl!, sourceUpdatedAt: nullable(response.data.updated_at),
      relativePath: "front-page.md", metadata: { frontPage: true, canvasPageId: response.data.page_id }
    }, syncRunId, summary, discovered);
    summary.canvas.frontPage = 1;
  }

  private async syncModules(course: CourseRecord, source: SourceRecord, syncRunId: string, summary: CourseSyncSummary, discovered: SourceRecord[]): Promise<CanvasObject[]> {
    const modules = sortCanvasModules(await this.client.paginate<CanvasObject>(`/api/v1/courses/${course.canvasId}/modules?per_page=100`));
    const moduleMarkdown: string[] = [`# ${course.code} modules`];
    const moduleLinks: ExtractedLink[] = [];
    for (const module of modules) {
      const moduleId = stableId("module", course.id, canvasIdOf(module.id));
      this.database.raw.prepare(`
        INSERT INTO modules(id,course_id,canvas_id,title,position,unlock_at,raw_json,updated_at) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(course_id,canvas_id) DO UPDATE SET title=excluded.title,position=excluded.position,unlock_at=excluded.unlock_at,raw_json=excluded.raw_json,updated_at=excluded.updated_at
      `).run(moduleId, course.id, text(module.id), text(module.name), numeric(module.position) ?? 0, nullable(module.unlock_at), JSON.stringify(module), nowIso());
      moduleMarkdown.push("", `## ${text(module.name)}`);
      const items = sortCanvasModuleItems(await this.client.paginate<CanvasObject>(`/api/v1/courses/${course.canvasId}/modules/${module.id}/items?per_page=100&include[]=content_details`));
      for (const item of items) {
        const itemId = stableId("module_item", moduleId, text(item.id));
        const contentDetails = item.content_details && typeof item.content_details === "object" ? item.content_details as CanvasObject : {};
        this.database.raw.prepare(`
          INSERT INTO module_items(id,module_id,course_id,canvas_id,content_id,type,title,position,indent,url,html_url,due_at,raw_json,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(module_id,canvas_id) DO UPDATE SET content_id=excluded.content_id,type=excluded.type,title=excluded.title,position=excluded.position,
            indent=excluded.indent,url=excluded.url,html_url=excluded.html_url,due_at=excluded.due_at,raw_json=excluded.raw_json,updated_at=excluded.updated_at
        `).run(itemId, moduleId, course.id, text(item.id), nullable(item.content_id), text(item.type) || "Unknown", text(item.title), numeric(item.position) ?? 0,
          numeric(item.indent) ?? 0, nullable(item.url), nullable(item.html_url), nullable(contentDetails.due_at), JSON.stringify(item), nowIso());
        const indent = "  ".repeat(Math.max(0, numeric(item.indent) ?? 0));
        const itemUrl = safeUrl(item.external_url) ?? safeUrl(item.html_url);
        moduleMarkdown.push(`${indent}- [${text(item.type) || "Unknown"}] ${text(item.title)}${itemUrl ? ` — ${itemUrl}` : ""}`);
        if (text(item.type) === "ExternalUrl" || text(item.type) === "ExternalTool") {
          const target = itemUrl;
          const canonical = target ? canonicalizeUrl(target) : null;
          if (target && canonical) {
            moduleLinks.push({ url: target, canonicalUrl: canonical, text: text(item.title), rel: null, isFile: false });
          }
        }
      }
      summary.canvas.moduleItems = (summary.canvas.moduleItems ?? 0) + items.length;
    }
    const content = moduleMarkdown.join("\n");
    const result = await this.store.saveDocument(
      course,
      { courseId: course.id, sourceId: source.id, externalId: `modules:${course.canvasId}`, kind: "canvas", authority: "authoritative", title: `${course.code} module structure`, url: `${course.canvasUrl}/modules`, canonicalUrl: `${course.canvasUrl}/modules`, content, mimeType: "text/markdown" },
      semanticChunks(content),
      { relativePath: "modules.md", syncRunId }
    );
    this.trackChange(summary, result.change);
    discovered.push(...discoverCourseLinks(this.database, this.config, course, result.record.id, moduleLinks));
    summary.canvas.modules = modules.length;
    return modules;
  }

  private async syncPages(course: CourseRecord, source: SourceRecord, syncRunId: string, summary: CourseSyncSummary, discovered: SourceRecord[]): Promise<void> {
    let pages: CanvasObject[];
    try {
      pages = await this.client.paginate<CanvasObject>(`/api/v1/courses/${course.canvasId}/pages?per_page=100`);
    } catch (error) {
      if (error instanceof CanvasError && error.status === 404) {
        summary.canvas.pages = 0;
        return;
      }
      throw error;
    }
    for (const page of pages) {
      const slug = encodeURIComponent(text(page.url) || text(page.page_id));
      let full;
      try {
        full = await this.client.requestJson<CanvasObject>(`/api/v1/courses/${course.canvasId}/pages/${slug}`);
      } catch (error) {
        rethrowIfDisconnected(error);
        if (!(error instanceof CanvasError) || error.status !== 403) throw error;
        summary.warnings.push({ course: course.code, source: "Canvas", message: "Skipped a restricted Canvas page (HTTP 403)." });
        continue;
      }
      await this.saveHtmlDocument(course, source, {
        externalId: `page:${text(full.data.page_id) || text(full.data.url)}`, kind: "canvas_page", authority: "authoritative",
        title: text(full.data.title) || text(full.data.url), html: text(full.data.body), url: safeUrl(full.data.html_url) || `${course.canvasUrl}/pages/${slug}`,
        sourceUpdatedAt: nullable(full.data.updated_at), relativePath: path.join("canvas-pages", `${sanitizeFilename(text(full.data.title), "page")}-${full.data.page_id == null ? sha256(slug).slice(0, 8) : canvasIdOf(full.data.page_id)}.md`),
        metadata: { canvasPageId: full.data.page_id, frontPage: full.data.front_page }
      }, syncRunId, summary, discovered);
      summary.canvas.pages = (summary.canvas.pages ?? 0) + 1;
    }
  }

  private upsertAssignment(course: CourseRecord, source: SourceRecord, assignment: CanvasObject, syncRunId: string): "added" | "updated" | "unchanged" {
    const canvasId = canvasIdOf(assignment.id);
    const id = stableId("assignment", course.id, canvasId);
    const normalizedDueAt = toUtcIso(nullable(assignment.due_at));
    const normalizedUnlockAt = toUtcIso(nullable(assignment.unlock_at));
    const normalizedLockAt = toUtcIso(nullable(assignment.lock_at));
    const selected = { name: assignment.name, description: assignment.description, due_at: assignment.due_at, unlock_at: assignment.unlock_at, lock_at: assignment.lock_at, points_possible: assignment.points_possible, submission_types: assignment.submission_types };
    const hash = selectedHash(selected);
    const existing = this.database.raw.prepare("SELECT content_hash,due_at FROM assignments WHERE id=?").get(id) as Record<string, unknown> | undefined;
    const change = !existing ? "added" : String(existing.content_hash) === hash ? "unchanged" : "updated";
    this.database.raw.prepare(`
      INSERT INTO assignments(id,course_id,canvas_id,assignment_group_id,name,description,due_at,unlock_at,lock_at,points_possible,submission_types_json,html_url,raw_json,content_hash,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(course_id,canvas_id) DO UPDATE SET assignment_group_id=excluded.assignment_group_id,name=excluded.name,
      description=excluded.description,due_at=excluded.due_at,unlock_at=excluded.unlock_at,lock_at=excluded.lock_at,points_possible=excluded.points_possible,
      submission_types_json=excluded.submission_types_json,html_url=excluded.html_url,raw_json=excluded.raw_json,content_hash=excluded.content_hash,updated_at=excluded.updated_at
    `).run(id, course.id, canvasId, nullable(assignment.assignment_group_id), text(assignment.name), text(assignment.description), normalizedDueAt, normalizedUnlockAt, normalizedLockAt,
      numeric(assignment.points_possible), JSON.stringify(assignment.submission_types ?? []), nullable(assignment.html_url), JSON.stringify(assignment), hash, nowIso());
    if (change !== "unchanged") {
      this.database.recordChange({ courseId: course.id, sourceId: source.id, entityType: "assignment", entityId: id, changeType: change === "added" ? "new" : "changed", title: text(assignment.name), before: existing ?? null, after: selected, syncRunId });
      if (existing && nullable(existing.due_at) !== normalizedDueAt) {
        this.database.recordChange({ courseId: course.id, sourceId: source.id, entityType: "deadline", entityId: id, changeType: "deadline_changed", title: text(assignment.name), before: { dueAt: existing.due_at }, after: { dueAt: assignment.due_at }, syncRunId });
      }
    }
    const dueAt = normalizedDueAt;
    if (dueAt) {
      this.database.raw.prepare(`
        INSERT INTO deadlines(id,course_id,assignment_id,title,due_at,date_text,source_type,confidence,url,updated_at)
        VALUES(?,?,?,?,?,?,'canvas_assignment','authoritative',?,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,due_at=excluded.due_at,date_text=excluded.date_text,url=excluded.url,updated_at=excluded.updated_at
      `).run(stableId("deadline", id), course.id, id, text(assignment.name), dueAt, osloDateTime(dueAt, this.config.timezone), safeUrl(assignment.html_url), nowIso());
    } else if (assignment.due_at === null) {
      this.database.raw.prepare("DELETE FROM deadlines WHERE assignment_id=? AND source_type='canvas_assignment'").run(id);
    }
    return change;
  }

  private async syncAssignments(course: CourseRecord, source: SourceRecord, syncRunId: string, summary: CourseSyncSummary, discovered: SourceRecord[]): Promise<void> {
    const assignments = await this.client.paginate<CanvasObject>(`/api/v1/courses/${course.canvasId}/assignments?per_page=100&include[]=all_dates&order_by=position`);
    const output = [`# ${course.code} assignments`];
    for (const assignment of assignments) {
      const change = this.upsertAssignment(course, source, assignment, syncRunId);
      this.trackChange(summary, change);
      const url = safeUrl(assignment.html_url) || `${course.canvasUrl}/assignments/${assignment.id}`;
      const extracted = htmlAsMarkdown(text(assignment.description), url);
      const content = [
        `# ${text(assignment.name)}`,
        "",
        `- Due: ${osloDateTime(nullable(assignment.due_at), this.config.timezone) ?? "No due date"}`,
        `- Points: ${assignment.points_possible ?? "Not specified"}`,
        `- Submission types: ${Array.isArray(assignment.submission_types) ? assignment.submission_types.join(", ") : "Not specified"}`,
        `- Canvas: ${url}`,
        "",
        extracted.markdown
      ].join("\n");
      const document = await this.store.saveDocument(
        course,
        { courseId: course.id, sourceId: source.id, externalId: `assignment:${assignment.id}`, kind: "canvas_assignment", authority: "authoritative", title: text(assignment.name), url, canonicalUrl: url, content, mimeType: "text/markdown", sourceUpdatedAt: nullable(assignment.updated_at), metadata: { canvasAssignmentId: assignment.id, dueAt: assignment.due_at, allDates: assignment.all_dates } },
        semanticChunks(content, { single: true }),
        { relativePath: path.join("assignments", `${sanitizeFilename(text(assignment.name), "assignment")}-${assignment.id}.md`), syncRunId }
      );
      discoverCourseLinks(this.database, this.config, course, document.record.id, extracted.links).forEach((item) => discovered.push(item));
      output.push("", `## ${text(assignment.name)}`, `- Due: ${osloDateTime(nullable(assignment.due_at), this.config.timezone) ?? "No due date"}`, `- URL: ${url}`);
    }
    await writeFile(path.join(this.store.courseDirectory(course), "assignments.md"), `${output.join("\n")}\n`, "utf8");
    summary.canvas.assignments = assignments.length;
  }

  private async syncTopics(course: CourseRecord, source: SourceRecord, syncRunId: string, summary: CourseSyncSummary, discovered: SourceRecord[], announcements: boolean): Promise<void> {
    const endpoint = `/api/v1/courses/${course.canvasId}/discussion_topics?per_page=100${announcements ? "&only_announcements=true" : "&exclude_context_module_locked_topics=true"}`;
    let topics = await this.client.paginate<CanvasObject>(endpoint);
    topics = topics.filter((topic) => Boolean(topic.is_announcement) === announcements);
    const table = announcements ? "announcements" : "discussions";
    const kind = announcements ? "canvas_announcement" : "canvas_discussion";
    for (const topic of topics) {
      const canvasId = canvasIdOf(topic.id);
      const id = stableId(announcements ? "announcement" : "discussion", course.id, canvasId);
      const author = topic.author && typeof topic.author === "object" ? nullable((topic.author as CanvasObject).display_name ?? (topic.author as CanvasObject).name) : null;
      const date = nullable(topic.posted_at ?? topic.delayed_post_at ?? topic.created_at);
      const selected = { title: topic.title, message: topic.message, author, date };
      const hash = selectedHash(selected);
      const existing = this.database.raw.prepare(`SELECT content_hash FROM ${table} WHERE id=?`).get(id) as Record<string, unknown> | undefined;
      const change = !existing ? "added" : String(existing.content_hash) === hash ? "unchanged" : "updated";
      this.database.raw.prepare(`
        INSERT INTO ${table}(id,course_id,canvas_id,title,author,${announcements ? "published_at" : "posted_at"},message,html_url,raw_json,content_hash,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(course_id,canvas_id) DO UPDATE SET title=excluded.title,author=excluded.author,
        ${announcements ? "published_at" : "posted_at"}=excluded.${announcements ? "published_at" : "posted_at"},message=excluded.message,html_url=excluded.html_url,raw_json=excluded.raw_json,content_hash=excluded.content_hash,updated_at=excluded.updated_at
      `).run(id, course.id, canvasId, text(topic.title), author, date, text(topic.message), nullable(topic.html_url), JSON.stringify(topic), hash, nowIso());
      if (change !== "unchanged") this.database.recordChange({ courseId: course.id, sourceId: source.id, entityType: announcements ? "announcement" : "discussion", entityId: id, changeType: change === "added" ? "new" : "changed", title: text(topic.title), before: existing ?? null, after: selected, syncRunId });
      this.trackChange(summary, change);
      const url = safeUrl(topic.html_url) || `${course.canvasUrl}/discussion_topics/${canvasId}`;
      await this.saveHtmlDocument(course, source, {
        externalId: `${announcements ? "announcement" : "discussion"}:${canvasId}`, kind, authority: "authoritative", title: text(topic.title), html: text(topic.message), url,
        sourceUpdatedAt: nullable(topic.updated_at ?? date), relativePath: path.join(announcements ? "announcements" : "discussions", `${sanitizeFilename(text(topic.title), kind)}-${canvasId}.md`),
        metadata: { author, publishedAt: date, canvasTopicId: canvasId }
      }, syncRunId, undefined, discovered);
    }
    summary.canvas[announcements ? "announcements" : "discussions"] = topics.length;
  }

  private async syncTabs(course: CourseRecord, source: SourceRecord, syncRunId: string, discovered: SourceRecord[]): Promise<void> {
    const response = await this.client.requestJson<CanvasObject[]>(`/api/v1/courses/${course.canvasId}/tabs`);
    const links: ExtractedLink[] = [];
    const markdown = [`# ${course.code} Canvas navigation`];
    for (const tab of response.data) {
      const url = safeUrl(tab.html_url) ?? safeUrl(tab.url);
      markdown.push(`- ${text(tab.label) || text(tab.id)}${url ? ` — ${url}` : ""}`);
      const canonical = url ? canonicalizeUrl(url) : null;
      if (url && canonical) links.push({ url, canonicalUrl: canonical, text: text(tab.label), rel: null, isFile: false });
    }
    const content = markdown.join("\n");
    const result = await this.store.saveDocument(
      course,
      { courseId: course.id, sourceId: source.id, externalId: `tabs:${course.canvasId}`, kind: "canvas", authority: "authoritative", title: `${course.code} Canvas navigation`, url: course.canvasUrl, canonicalUrl: course.canvasUrl, content, mimeType: "text/markdown" },
      semanticChunks(content),
      { relativePath: "navigation.md", syncRunId }
    );
    discovered.push(...discoverCourseLinks(this.database, this.config, course, result.record.id, links));
  }

  private async syncFiles(course: CourseRecord, source: SourceRecord, syncRunId: string, summary: CourseSyncSummary, downloadFiles: boolean): Promise<void> {
    const filesById = new Map<string, CanvasObject>();
    let listingError: string | null = null;
    try {
      for (const file of await this.client.paginate<CanvasObject>(`/api/v1/courses/${course.canvasId}/files?per_page=100`)) filesById.set(canvasIdOf(file.id), file);
    } catch (error) {
      rethrowIfDisconnected(error);
      listingError = error instanceof Error ? error.message : String(error);
      this.logger?.debug({ course: course.code, error: listingError }, "Canvas Files area is unavailable; resolving referenced files individually");
    }

    const moduleReferences = this.database.raw.prepare(`
      SELECT DISTINCT content_id,title,url,html_url FROM module_items
      WHERE course_id=? AND lower(type)='file' AND content_id IS NOT NULL
    `).all(course.id) as CanvasObject[];
    const linkedReferences = this.database.raw.prepare(`
      SELECT DISTINCT l.url FROM links l JOIN documents d ON d.id=l.from_document_id
      WHERE l.course_id=? AND d.removed_at IS NULL AND l.url LIKE '%/files/%'
    `).all(course.id) as CanvasObject[];
    const references = new Map<string, string>();
    for (const reference of moduleReferences) {
      const id = canvasIdOf(reference.content_id);
      references.set(id, text(reference.title));
    }
    for (const reference of linkedReferences) {
      const url = text(reference.url);
      let id: string | undefined;
      try {
        const parsed = new URL(url);
        const match = parsed.pathname.match(/^\/(?:api\/v1\/)?(?:courses\/(\d+)\/)?files\/([1-9]\d{0,19})(?:\/|$)/);
        if (parsed.origin === new URL(this.config.canvasBaseUrl).origin && (!match?.[1] || match[1] === course.canvasId)) id = match?.[2];
      } catch {
        // Ignore malformed provenance links.
      }
      if (id && !references.has(id)) references.set(id, `Canvas file ${id}`);
    }
    for (const [id, title] of references) {
      if (filesById.has(id)) continue;
      // A link is only a hint. Resolve it within this course and respect the
      // response without retrying against the account-wide file endpoint.
      try {
        const response = await this.client.requestJson<CanvasObject>(`/api/v1/courses/${course.canvasId}/files/${id}`);
        if (canvasIdOf(response.data.id) !== id) throw new CanvasError("Canvas returned a different file than requested");
        filesById.set(id, response.data);
      } catch (error) {
        rethrowIfDisconnected(error);
        const message = error instanceof Error ? error.message : String(error);
        summary.warnings.push({ course: course.code, source: "Canvas", message: `referenced file ${title}: ${message}` });
      }
    }
    if (listingError) {
      summary.warnings.push({ course: course.code, source: "Canvas", message: "Incomplete Canvas file listing. " + listingError });
    }
    const files = [...filesById.values()];
    summary.canvas.files = files.length;
    const folders = await this.client.paginate<CanvasObject>(`/api/v1/courses/${course.canvasId}/folders?per_page=100`).catch(error => {
      rethrowIfDisconnected(error);
      return [];
    });
    const folderNames = new Map(folders.map((folder) => [text(folder.id), text(folder.full_name) || text(folder.name)]));
    for (const file of files) {
      const canvasId = canvasIdOf(file.id);
      if (file.locked_for_user === true || file.hidden_for_user === true || file.locked === true || file.hidden === true) {
        summary.warnings.push({ course: course.code, source: "Canvas", message: "Skipped a restricted Canvas file." });
        continue;
      }
      const fileId = stableId("file", source.id, canvasId);
      const name = canvasFilename(text(file.filename) || text(file.display_name) || `canvas-file-${canvasId}`);
      const mimeType = text(file.content_type ?? file["content-type"]);
      const size = numeric(file.size) ?? 0;
      const updatedAt = toUtcIso(nullable(file.updated_at ?? file.modified_at));
      const extractionVersion = fileExtractionVersion(name);
      const downloadUrl = text(file.url);
      const sourceUrl = `${course.canvasUrl}/files/${encodeURIComponent(canvasId)}`;
      const existing = this.database.raw.prepare(`
        SELECT f.source_updated_at,f.size,f.local_path,f.content_hash,f.extracted_document_id,f.unreadable_reason,f.metadata_json,
               d.metadata_json AS document_metadata_json
        FROM files f LEFT JOIN documents d ON d.id=f.extracted_document_id WHERE f.id=?
      `).get(fileId) as Record<string, unknown> | undefined;
      const documentMetadata = metadataObject(existing?.document_metadata_json);
      const fileMetadata = metadataObject(existing?.metadata_json);
      const needsExtractionUpgrade = Number(documentMetadata.extractionVersion ?? fileMetadata.extractionVersion ?? 0) < extractionVersion;
      const needsRetry = fileMetadata.pendingDownload || /^(?:Extraction failed:|Legacy DOC extraction is not available|Download failed:)/.test(text(existing?.unreadable_reason));
      const unchanged = existing && existing.local_path && updatedAt && !needsRetry && !needsExtractionUpgrade
        && equivalentTimestamp(existing.source_updated_at, updatedAt) && Number(existing.size) === size;
      // A metadata-only sync or a failed replacement can leave an older
      // extracted document behind. Never mark that document up to date.
      let pendingDownload = !unchanged && shouldDownloadFile(name, mimeType);
      let localPath = nullable(existing?.local_path);
      let contentHash = nullable(existing?.content_hash);
      let documentId: string | null = null;
      let unreadableReason: string | null = nullable(existing?.unreadable_reason);
      if (downloadFiles && this.config.downloadFiles && pendingDownload) {
        if (size > this.config.maxDownloadBytes) {
          unreadableReason = `File exceeds configured download limit (${this.config.maxDownloadBytes} bytes)`;
          summary.warnings.push({ course: course.code, source: "Canvas", message: unreadableReason });
        } else if (!downloadUrl) {
          unreadableReason = "Canvas file has no accessible download URL";
          summary.warnings.push({ course: course.code, source: "Canvas", message: unreadableReason });
        } else {
          try {
            const downloadPath = new URL(downloadUrl, this.config.canvasBaseUrl).pathname;
            const linkedCourse = downloadPath.match(/\/courses\/(\d+)\/files\//)?.[1];
            if (linkedCourse && linkedCourse !== course.canvasId) throw new CanvasError("Mismatched Canvas course link");
            if (downloadPath.match(/\/files\/(\d+)(?:\/|$)/)?.[1] !== canvasId) throw new CanvasError("Mismatched Canvas file link");
            this.database.syncProgress(syncRunId, "downloading_file", { course: course.code, file: name, url: sourceUrl });
            const binary = await this.client.requestBinary(downloadUrl, this.config.maxDownloadBytes);
            if (binary.data.byteLength > this.config.maxDownloadBytes) throw new CanvasError(`Downloaded file ${name} exceeds configured size limit`);
            const directory = path.join(this.store.courseDirectory(course), "files");
            await mkdir(directory, { recursive: true });
            localPath = path.join(directory, `${canvasId}-${sanitizeFilename(name)}.bin`);
            await writeFile(localPath, binary.data);
            contentHash = sha256(binary.data);
            this.database.syncProgress(syncRunId, "extracting_file", { course: course.code, file: name, url: sourceUrl });
            const extraction = await extractFileText(name, binary.data, mimeType);
            unreadableReason = extraction.unreadableReason;
            pendingDownload = false;
            if (unreadableReason) {
              summary.warnings.push({ course: course.code, source: "Canvas", message: `file ${name}: ${unreadableReason}` });
              this.logger?.warn({ course: course.code, file: name, error: unreadableReason }, "Canvas file extraction failed; continuing sync");
            }
            if (extraction.text.trim()) {
              const result = await this.store.saveDocument(
                course,
                { courseId: course.id, sourceId: source.id, externalId: `file:${canvasId}`, kind: "canvas_file", authority: "official_course_material", title: canvasFilename(text(file.display_name) || name), url: sourceUrl, canonicalUrl: sourceUrl, content: extraction.text, mimeType, localPath, sourceUpdatedAt: updatedAt, metadata: { canvasFileId: canvasId, filename: name, extraction: extraction.metadata, unit: extraction.unit, extractionVersion, sourceContentHash: contentHash } },
                semanticChunks(extraction.text),
                { relativePath: path.join("extracted", `${canvasId}-${sanitizeFilename(name)}.md`), syncRunId, recordChanges: !existing || existing.content_hash !== contentHash }
              );
              documentId = result.record.id;
              summary.canvas.extractedFiles = (summary.canvas.extractedFiles ?? 0) + 1;
              this.trackChange(summary, result.change);
            }
          } catch (error) {
            rethrowIfDisconnected(error);
            pendingDownload = true;
            const message = error instanceof CanvasError ? error.message : "Could not save or extract this Canvas file";
            unreadableReason = `Download failed: ${message}`;
            summary.warnings.push({ course: course.code, source: "Canvas", message: `file ${name}: ${message}` });
            this.logger?.warn({ course: course.code, file: name, error: message }, "Canvas file failed; continuing with remaining files");
          }
        }
      }
      this.database.raw.prepare(`
        INSERT INTO files(id,course_id,source_id,external_id,name,display_name,folder,mime_type,size,source_url,source_updated_at,etag,content_hash,local_path,extracted_document_id,unreadable_reason,metadata_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,external_id) DO UPDATE SET name=excluded.name,display_name=excluded.display_name,
        folder=excluded.folder,mime_type=excluded.mime_type,size=excluded.size,source_url=excluded.source_url,source_updated_at=excluded.source_updated_at,
        etag=COALESCE(excluded.etag,files.etag),content_hash=COALESCE(excluded.content_hash,files.content_hash),local_path=COALESCE(excluded.local_path,files.local_path),
        extracted_document_id=COALESCE(excluded.extracted_document_id,files.extracted_document_id),unreadable_reason=excluded.unreadable_reason,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at
      `).run(fileId, course.id, source.id, canvasId, name, canvasFilename(text(file.display_name)) || null, folderNames.get(text(file.folder_id)) ?? null, mimeType || null, size, sourceUrl,
        updatedAt, null, contentHash, localPath, documentId, unreadableReason, JSON.stringify({ canvasFileId: canvasId, folderId: nullable(file.folder_id), pendingDownload, extractionVersion }), nowIso(), nowIso());
      this.database.raw.prepare("UPDATE documents SET url=?,canonical_url=? WHERE id=(SELECT extracted_document_id FROM files WHERE id=?)").run(sourceUrl, sourceUrl, fileId);
      if (!existing) this.database.recordChange({ courseId: course.id, sourceId: source.id, documentId, entityType: "file", entityId: fileId, changeType: "new", title: name, after: { size, updatedAt, url: sourceUrl, documentKind: "canvas_file" }, syncRunId });
      else if (fileContentChanged(existing, { size, sourceUpdatedAt: updatedAt, contentHash })) this.database.recordChange({ courseId: course.id, sourceId: source.id, documentId: documentId ?? nullable(existing.extracted_document_id), entityType: "file", entityId: fileId, changeType: "changed", title: name, before: { size: existing.size, sourceUpdatedAt: existing.source_updated_at, contentHash: existing.content_hash }, after: { size, sourceUpdatedAt: updatedAt, contentHash, url: sourceUrl, documentKind: "canvas_file" }, syncRunId });
    }
  }
}
