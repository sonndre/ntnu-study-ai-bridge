import { readFile } from "node:fs/promises";
import { setImmediate as yieldToTools } from "node:timers/promises";
import type { StudyDatabase } from "./database.js";
import type { SyncWarning } from "./types.js";
import { extractHtml, HTML_EXTRACTION_VERSION } from "./content/html.js";
import { extractDeadlines } from "./content/deadline.js";
import { semanticChunks } from "./content/chunk.js";
import { extractFileTextIsolated } from "./content/isolated-files.js";
import { fileExtractionVersion } from "./content/files.js";
import { isNoOpFileChange } from "./content/file-changes.js";
import { nowIso, stableId } from "./utils.js";

const REPAIR_VERSION = "1.2.6";
type Row = Record<string, unknown>;

/** Replay retained local sources, even when a website now returns 304/robots deny.
 * This changes the derived index only, never the original downloads/profile.
 * The caller holds the cross-process sync lease; each document yields to MCP.
 */
export async function repairCachedIndex(database: StudyDatabase, timezone: string, runId: string): Promise<SyncWarning[]> {
  if (database.getMeta("index_repair_version") === REPAIR_VERSION) return [];
  const warnings: SyncWarning[] = [];
  const ids = database.raw.prepare("SELECT id FROM documents WHERE removed_at IS NULL").all() as Row[];
  for (const { id } of ids) {
    const document = database.getDocument(String(id));
    if (!document) continue;
    const isWebsite = ["ntnu_wiki", "ntnu_course_site"].includes(document.kind);
    const isCanvasProse = ["canvas_page", "canvas_announcement", "canvas_discussion"].includes(document.kind);
    try {
      if (isWebsite || isCanvasProse) {
        database.syncProgress(runId, "repairing_cached_page", { url: document.url ?? undefined });
        let page;
        if (document.rawHtmlPath) {
          const html = await readFile(document.rawHtmlPath, "utf8");
          page = extractHtml(isCanvasProse ? `<html><body><main>${html}</main></body></html>` : html, document.url!);
          database.upsertDocument({
            ...document, title: isWebsite ? page.title : document.title, content: page.markdown,
            sourceUpdatedAt: document.sourceUpdatedAt ?? page.sourceUpdatedAt,
            metadata: { ...document.metadata, headings: page.headings, headingSource: page.headingSource, htmlExtractionVersion: HTML_EXTRACTION_VERSION }
          }, semanticChunks(page.markdown), undefined, false);
        } else {
          page = { title: document.title, markdown: document.content, canonicalUrl: document.canonicalUrl ?? document.url ?? "", headings: [], links: [], tables: [], sourceUpdatedAt: document.sourceUpdatedAt, robots: { noindex: false, nofollow: false } };
        }
        page.sourceUpdatedAt = document.sourceUpdatedAt ?? page.sourceUpdatedAt;
        const deadlines = extractDeadlines(page, timezone, database.getCourse(document.courseId)?.code);
        const sourceType = isWebsite ? "course_webpage" : document.kind;
        database.transaction(() => {
          if (document.rawHtmlPath) {
            database.raw.prepare("DELETE FROM deadlines WHERE document_id=? AND source_type=? AND assignment_id IS NULL").run(document.id, sourceType);
          } else {
            // Markdown alone cannot reconstruct every table. Retain existing
            // table deadlines; discard only the known ambiguous range parser bug.
            for (const row of database.raw.prepare("SELECT id,date_text FROM deadlines WHERE document_id=? AND source_type=? AND assignment_id IS NULL").all(document.id, sourceType) as Row[]) {
              if (/^\d{1,2}-\d{1,2}$/.test(String(row.date_text ?? ""))) database.raw.prepare("DELETE FROM deadlines WHERE id=?").run(String(row.id));
            }
          }
          for (const deadline of deadlines) {
            database.raw.prepare(`INSERT INTO deadlines(id,course_id,document_id,title,due_at,date_text,source_type,confidence,url,updated_at,extraction_method) VALUES(?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(id) DO UPDATE SET title=excluded.title,due_at=excluded.due_at,date_text=excluded.date_text,confidence=excluded.confidence,url=excluded.url,updated_at=excluded.updated_at,extraction_method=excluded.extraction_method`)
              .run(stableId("deadline", document.id, deadline.key), document.courseId, document.id, deadline.title, deadline.dueAt, deadline.dateText, sourceType, isWebsite ? "informational" : "authoritative", document.url, nowIso(), deadline.extractionMethod);
          }
        });
      } else if (/\.ipynb$/i.test(document.title)) {
        const file = database.raw.prepare("SELECT * FROM files WHERE extracted_document_id=?").get(document.id) as Row | undefined;
        if (!file?.local_path) continue;
        database.syncProgress(runId, "repairing_cached_notebook", { file: String(file.name) });
        const extraction = await extractFileTextIsolated(String(file.name), new Uint8Array(await readFile(String(file.local_path))), String(file.mime_type ?? ""));
        if (extraction.unreadableReason) throw new Error(extraction.unreadableReason);
        const extractionVersion = fileExtractionVersion(String(file.name));
        database.upsertDocument({ ...document, content: extraction.text, metadata: { ...document.metadata, extraction: extraction.metadata, unit: extraction.unit, extractionVersion, sourceContentHash: file.content_hash } }, semanticChunks(extraction.text), undefined, false);
        database.raw.prepare("UPDATE files SET metadata_json=?,unreadable_reason=NULL WHERE id=?")
          .run(JSON.stringify({ ...JSON.parse(String(file.metadata_json ?? "{}")), extractionVersion }), String(file.id));
      }
    } catch (error) {
      warnings.push({ source: document.title, message: `Cached index repair: ${error instanceof Error ? error.message : String(error)}` });
    }
    await yieldToTools();
  }

  for (const row of database.raw.prepare("SELECT id,entity_type,change_type,before_json,after_json FROM changes WHERE entity_type IN ('file','deadline')").all() as Row[]) {
    const before = row.before_json ? JSON.parse(String(row.before_json)) : null;
    const after = row.after_json ? JSON.parse(String(row.after_json)) : null;
    const wrongDate = row.entity_type === "deadline" && [before, after].some(value => /^\d{1,2}-\d{1,2}$/.test(String(value?.dateText ?? value?.date_text ?? "")));
    if (wrongDate || isNoOpFileChange({ entityType: row.entity_type, changeType: row.change_type, before, after })) {
      // Preserve audit history but do not present local parser repairs as an
      // instructor changing a deadline or publishing new course material.
      database.raw.prepare("UPDATE changes SET change_type='index_maintenance' WHERE id=?").run(Number(row.id));
    }
  }
  if (warnings.length === 0) database.setMeta("index_repair_version", REPAIR_VERSION);
  return warnings;
}
