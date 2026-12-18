import { DateTime } from "luxon";
import { classifyStudyChanges } from "./briefing.js";
import { isNoOpFileChange } from "./content/file-changes.js";
import type { StudyDatabase } from "./database.js";
import { parseRelativeDate } from "./utils.js";

export type BriefingOptions = { since?: string; markSeen?: boolean; limit?: number; offset?: number };

// Rank the whole unread range once. Keep only ordering and summary data between
// pages. Full snapshots and source URLs are loaded for the requested IDs only.
function openWindow(db: StudyDatabase, sinceInput: string | undefined, zone: string, asOf: string) {
  const base = db.getMeta("last_briefing_change_id");
  const previous = db.getMeta("last_briefing_at");
  const since = sinceInput !== undefined ? parseRelativeDate(sinceInput, zone)
    : previous ?? DateTime.fromISO(asOf).minus({ days: 7 }).toUTC().toISO()!;
  const afterId = sinceInput !== undefined ? 0 : Number(base ?? 0);
  const rows = db.raw.prepare(`
    SELECT ch.id, ch.course_id, ch.entity_type, ch.change_type, ch.title, ch.detected_at,
           ch.before_json, ch.after_json, d.kind AS document_kind
    FROM changes ch LEFT JOIN documents d ON d.id=ch.document_id
    WHERE ch.change_type <> 'index_maintenance' AND ch.id > ? AND ch.detected_at >= ?
    ORDER BY ch.id DESC
  `).iterate(afterId, afterId > 0 ? "" : since);
  const candidates = [];
  let throughId = afterId;
  for (const row of rows) {
    throughId = Math.max(throughId, Number(row.id));
    const before = row.before_json ? JSON.parse(String(row.before_json)) : null;
    const after = row.after_json ? JSON.parse(String(row.after_json)) : null;
    if (isNoOpFileChange({ entityType: row.entity_type, changeType: row.change_type, before, after })) continue;
    candidates.push({
      id: row.id, courseId: row.course_id, entityType: row.entity_type, changeType: row.change_type,
      documentKind: row.document_kind, title: row.title, detectedAt: row.detected_at,
      before: { dueAt: before?.dueAt ?? before?.due_at }, after: { dueAt: after?.dueAt ?? after?.due_at }
    });
  }
  const ranked = classifyStudyChanges(candidates, new Date(asOf)).map(change => ({
    id: Number(change.id), courseId: Number(change.courseId), severity: change.severity,
    reason: change.reason, deadlineDirection: change.deadlineDirection, dueAt: change.dueAt,
    daysUntilDue: change.daysUntilDue, mandatory: change.mandatory
  }));
  return { base, previous, sinceInput, since, asOf, ranked, throughId, delivered: 0 };
}

type Window = ReturnType<typeof openWindow>;

/** One pending read and one independent preview per stdio server. A restart
 * can replay an unfinished briefing, but cannot acknowledge its unseen pages. */
export class BriefingPages {
  private pending?: Window;
  private preview?: Window;

  page(db: StudyDatabase, options: BriefingOptions, zone: string, generatedAt: string) {
    const offset = Math.max(options.offset ?? 0, 0);
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
    const marking = (options.markSeen ?? true) && options.since === undefined;
    const prior = marking ? this.pending : this.preview;
    const window = offset > 0 && prior && prior.sinceInput === options.since
      ? prior : openWindow(db, options.since, zone, generatedAt);
    const selected = window.ranked.slice(offset, offset + limit);
    const end = offset + selected.length;
    const hasMore = end < window.ranked.length;
    const pagination = {
      offset, limit, returned: selected.length, total: window.ranked.length, hasMore,
      nextOffset: hasMore ? end : null
    };
    // Call only after the response data has been assembled successfully.
    const finish = () => {
      if (!marking) {
        this.preview = hasMore ? window : undefined;
        return false;
      }
      if (offset > window.delivered) return false;
      window.delivered = Math.max(window.delivered, end);
      this.pending = hasMore ? window : undefined;
      if (hasMore) return false;
      return db.transaction(() => {
        // Another server may have finished a newer briefing in this profile.
        if (db.getMeta("last_briefing_change_id") !== window.base ||
            db.getMeta("last_briefing_at") !== window.previous) return false;
        db.setMeta("last_briefing_at", window.asOf);
        db.setMeta("last_briefing_change_id", String(window.throughId));
        return true;
      });
    };
    return { ranked: window.ranked, since: window.since, selected, pagination, finish };
  }
}
