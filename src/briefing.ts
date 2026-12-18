import { sha256 } from "./utils.js";

export type ChangeSeverity = "critical" | "important" | "informational";

export interface ClassifiedChange extends Record<string, unknown> {
  severity: ChangeSeverity;
  reason: string;
  deadlineDirection: "earlier" | "later" | "unchanged" | null;
  dueAt: string | null;
  daysUntilDue: number | null;
  mandatory: boolean;
}

export function notificationBatch(changes: ClassifiedChange[], previousCursor: number): { changes: ClassifiedChange[]; critical: number; nextCursor: number } {
  const unseen = changes.filter((change) => Number(change.id ?? 0) > previousCursor);
  const important = unseen.filter((change) => change.severity !== "informational");
  return {
    changes: important,
    critical: important.filter((change) => change.severity === "critical").length,
    nextCursor: changes.reduce((maximum, change) => Math.max(maximum, Number(change.id ?? 0)), previousCursor)
  };
}

export function importantWarningMessages(warnings: Array<{ message?: string }>): string[] {
  return warnings.map((warning) => warning.message ?? "").filter((message) => /authenticat|FEIDE|expired|mandatory|obligatorisk|deadline|failed/i.test(message));
}

export function warningFingerprint(messages: string[]): string {
  return sha256([...messages].sort().join("\0"));
}

const MANDATORY_PATTERN = /\b(?:obligatorisk(?:e)?|mandatory|oblig\.?|øving(?:er)?)\b/iu;

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function dueAt(value: unknown): string | null {
  const object = objectValue(value);
  const candidate = object.dueAt ?? object.due_at;
  return typeof candidate === "string" && candidate ? candidate : null;
}

function daysUntil(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return null;
  return (timestamp - now.getTime()) / 86_400_000;
}

export function classifyStudyChanges(changes: Array<Record<string, unknown>>, now = new Date()): ClassifiedChange[] {
  const specific = new Set(changes.filter((change) => change.entityType !== "document")
    .map((change) => `${String(change.courseId ?? change.courseCode ?? "").toLowerCase()}|${String(change.title ?? "").toLowerCase()}`));
  const ranked: Record<ChangeSeverity, number> = { critical: 0, important: 1, informational: 2 };

  return changes
    .filter((change) => {
      if (change.entityType !== "document") return true;
      const kind = String(change.documentKind ?? "");
      const duplicateKind = ["canvas_assignment", "canvas_announcement", "canvas_discussion"].includes(kind);
      const key = `${String(change.courseId ?? change.courseCode ?? "").toLowerCase()}|${String(change.title ?? "").toLowerCase()}`;
      return !(duplicateKind && specific.has(key));
    })
    .map((change): ClassifiedChange => {
      const entityType = String(change.entityType ?? "");
      const changeType = String(change.changeType ?? "");
      const title = String(change.title ?? "");
      const beforeDue = dueAt(change.before);
      const afterDue = dueAt(change.after);
      const effectiveDue = afterDue ?? beforeDue;
      const remaining = daysUntil(effectiveDue, now);
      const mandatory = MANDATORY_PATTERN.test(title);
      let severity: ChangeSeverity = "informational";
      let reason = "Course material changed";
      let deadlineDirection: ClassifiedChange["deadlineDirection"] = null;

      if (entityType === "deadline") {
        if (beforeDue && afterDue) {
          deadlineDirection = Date.parse(afterDue) < Date.parse(beforeDue) ? "earlier" : Date.parse(afterDue) > Date.parse(beforeDue) ? "later" : "unchanged";
        }
        severity = deadlineDirection === "earlier" || (remaining != null && remaining >= 0 && remaining <= 3) ? "critical" : "important";
        reason = changeType === "deadline_changed"
          ? `Deadline moved${deadlineDirection && deadlineDirection !== "unchanged" ? ` ${deadlineDirection}` : ""}`
          : changeType === "removed_or_inaccessible" ? "Deadline removed or unavailable" : "New deadline";
      } else if (entityType === "assignment") {
        severity = remaining != null && remaining >= 0 && remaining <= 3 ? "critical" : "important";
        reason = changeType === "new" ? "New assignment" : "Assignment changed";
      } else if (entityType === "announcement") {
        severity = "important";
        reason = changeType === "new" ? "New announcement" : "Announcement changed";
      } else if (mandatory) {
        severity = "important";
        reason = "Mandatory activity or exercise changed";
      } else if (entityType === "file") {
        reason = changeType === "new" ? "New course file" : "Course file changed";
      } else if (changeType === "removed_or_inaccessible") {
        reason = "Course material removed or unavailable";
      }

      return {
        ...change,
        severity,
        reason,
        deadlineDirection,
        dueAt: effectiveDue,
        daysUntilDue: remaining == null ? null : Math.round(remaining * 10) / 10,
        mandatory
      };
    })
    .sort((a, b) => ranked[a.severity] - ranked[b.severity] || String(b.detectedAt ?? "").localeCompare(String(a.detectedAt ?? "")));
}
