import type { StudyDatabase } from "../database.js";
import type { CourseRecord, CourseSyncSummary, SourceRecord, SyncSummary } from "../types.js";
import { jsonParse } from "../utils.js";

export function hasCanvasContent(counts: Record<string, number>): boolean {
  // The Files count includes restricted entries. Navigation can be empty.
  return ["overview", "frontPage", "pages", "modules", "assignments", "announcements", "discussions", "extractedFiles"]
    .some(key => Number(counts[key]) > 0);
}

function validTime(value: string | null | undefined): value is string {
  return !!value && Number.isFinite(Date.parse(value));
}

function refreshOf(item: CourseSyncSummary, completedAt: string) {
  if (item.canvasRefresh !== undefined) return item.canvasRefresh;
  // 1.3.0 recorded a selector, component counts and a batch completion time.
  // Use those only to recover partial passes. Never infer a full success.
  if (item.canvas && hasCanvasContent(item.canvas) && Array.isArray(item.warnings) &&
      item.warnings.some(w => w?.source === "Canvas")) {
    return { at: completedAt, status: "partial" as const };
  }
  return null;
}

/** Read one snapshot per tool call. No migration, re-download or writes on upgrade. */
export function canvasHistory(db: StudyDatabase) {
  const sources = db.raw.prepare(`
    SELECT DISTINCT c.id,c.canvas_id,c.last_synced_at FROM courses c JOIN sources s ON c.id=s.course_id
    WHERE c.canvas_id IS NOT NULL AND s.type='canvas'
  `).all();
  const pending = new Map(sources.map(row => ["canvas:" + String(row.canvas_id), Number(row.id)]));
  const partial = new Map<number, string>();
  const rows = db.raw.prepare(`
    SELECT summary_json FROM sync_runs WHERE status='completed' AND summary_json IS NOT NULL ORDER BY rowid DESC
  `);
  const full = db.getMeta("last_successful_canvas_sync");
  let lastContentRefresh = validTime(full) ? full : null;
  let contentRefreshStatus = lastContentRefresh ? "complete" : "never";
  // A clean course in a mixed batch still counts as progress for the index.
  for (const source of sources) {
    const at = String(source.last_synced_at ?? "");
    if (validTime(at) && (!lastContentRefresh || Date.parse(at) > Date.parse(lastContentRefresh))) {
      lastContentRefresh = at;
      contentRefreshStatus = "partial";
    }
  }
  if (pending.size) {
    for (const row of rows.iterate()) {
      const run = jsonParse<SyncSummary | null>(String(row.summary_json), null);
      if (!Array.isArray(run?.courses) || !validTime(run.completedAt)) continue;
      for (const item of run.courses) {
        if (!item?.selector) continue;
        const id = pending.get(item.selector);
        if (!id) continue;
        const refresh = refreshOf(item, run.completedAt);
        if (!refresh || !validTime(refresh.at) || Date.parse(refresh.at) > Date.parse(run.completedAt)) continue;
        pending.delete(item.selector);
        if (refresh.status !== "partial") continue;
        partial.set(id, refresh.at);
        if (!lastContentRefresh || Date.parse(refresh.at) >= Date.parse(lastContentRefresh)) {
          lastContentRefresh = refresh.at;
          contentRefreshStatus = "partial";
        }
      }
      if (!pending.size) break;
    }
  }
  function forRecord(record: CourseRecord | SourceRecord, trustedSources: SourceRecord[] = []) {
    if ("canvasId" in record && !record.canvasId) {
      const dates = trustedSources.map(source => source.lastSyncedAt).filter(validTime).sort();
      const complete = dates.length > 0 && dates.length === trustedSources.length;
      return {
        lastSynchronized: dates.at(-1) ?? null,
        lastCompleteSync: complete ? dates[0]! : null,
        syncStatus: complete ? "complete" : dates.length ? "partial" : "never"
      };
    }
    const lastCompleteSync = validTime(record.lastSyncedAt) ? record.lastSyncedAt : null;
    const recent = "courseId" in record
      ? record.type === "canvas" ? partial.get(record.courseId) : undefined
      : partial.get(record.id);
    const isPartial = recent && (!lastCompleteSync || Date.parse(recent) >= Date.parse(lastCompleteSync));
    return {
      lastSynchronized: isPartial ? recent! : lastCompleteSync,
      lastCompleteSync,
      syncStatus: isPartial ? "partial" : lastCompleteSync ? "complete" : "never"
    };
  }
  return { forRecord, lastContentRefresh, contentRefreshStatus };
}
