import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { classifyStudyChanges, importantWarningMessages, notificationBatch, warningFingerprint } from "../src/briefing.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { appPaths } from "../src/paths.js";
import { StudyService } from "../src/service.js";

describe("course change briefing", () => {
  it("classifies imminent mandatory work and deadline movements", () => {
    const changes = classifyStudyChanges([
      { id: 1, courseCode: "ZZZ1001", entityType: "assignment", changeType: "new", title: "Obligatorisk øving 1", after: { due_at: "2026-08-22T10:00:00Z" }, detectedAt: "2026-08-20T10:00:00Z" },
      { id: 2, courseCode: "ZZZ1001", entityType: "deadline", changeType: "deadline_changed", title: "Øving 2", before: { dueAt: "2026-09-10T10:00:00Z" }, after: { dueAt: "2026-09-05T10:00:00Z" }, detectedAt: "2026-08-20T10:00:00Z" },
      { id: 3, courseCode: "ZZZ1001", entityType: "document", documentKind: "canvas_page", changeType: "changed", title: "Navigation", detectedAt: "2026-08-20T10:00:00Z" },
      { id: 4, courseCode: "ZZZ1001", entityType: "deadline", changeType: "deadline_changed", title: "Project", before: { dueAt: "2026-09-10T10:00:00Z" }, after: { dueAt: "2026-09-15T10:00:00Z" }, detectedAt: "2026-08-20T10:00:00Z" }
    ], new Date("2026-08-20T10:00:00Z"));
    expect(changes[0]).toEqual(expect.objectContaining({ severity: "critical" }));
    expect(changes.find((change) => change.entityType === "deadline")).toEqual(expect.objectContaining({ deadlineDirection: "earlier", severity: "critical" }));
    expect(changes.find((change) => change.title === "Project")).toEqual(expect.objectContaining({ deadlineDirection: "later", severity: "important" }));
    expect(changes.find((change) => change.title === "Navigation")).toEqual(expect.objectContaining({ severity: "informational" }));
  });

  it("deduplicates notification-worthy changes with a persistent numeric cursor", () => {
    const changes = classifyStudyChanges([
      { id: 10, entityType: "assignment", changeType: "new", title: "Exercise 1", detectedAt: "2026-08-20T10:00:00Z" },
      { id: 11, entityType: "document", changeType: "changed", title: "Navigation", detectedAt: "2026-08-20T10:00:00Z" }
    ], new Date("2026-08-20T10:00:00Z"));
    const first = notificationBatch(changes, 0);
    expect(first.changes.map((change) => change.id)).toEqual([10]);
    expect(first.nextCursor).toBe(11);
    expect(notificationBatch(changes, first.nextCursor).changes).toEqual([]);
  });

  it("limits warning toasts to actionable messages and gives repeat sets one stable fingerprint", () => {
    const messages = importantWarningMessages([
      { message: "Canvas authentication has expired" },
      { message: "Navigation page returned 404" },
      { message: "Mandatory deadline failed to load" }
    ]);
    expect(messages).toEqual(["Canvas authentication has expired", "Mandatory deadline failed to load"]);
    expect(warningFingerprint(messages)).toBe(warningFingerprint([...messages].reverse()));
  });

  it("returns source health, the next 14 days, and advances its local cursor", async () => {
    const database = new StudyDatabase(":memory:");
    const course = database.upsertCourse({ canvasId: "101", code: "ZZZ1001", name: "Algorithms", state: "current", canvasUrl: "https://canvas.example.edu/courses/101" });
    const dueAt = DateTime.now().plus({ days: 2 }).toUTC().toISO()!;
    database.raw.prepare("INSERT INTO deadlines(id,course_id,title,due_at,source_type,confidence,url,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .run("deadline-1", course.id, "Obligatorisk øving", dueAt, "canvas_assignment", "authoritative", "https://canvas.example.edu/courses/101/assignments/1", new Date().toISOString());
    database.recordChange({ courseId: course.id, entityType: "assignment", entityId: "assignment-1", changeType: "new", title: "Obligatorisk øving", after: { dueAt } });
    database.setMeta("canvas_auth_state", "authenticated");
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/briefing"));
    const first = await service.briefing({ markSeen: true });
    expect(first).toEqual(expect.objectContaining({
      summary: expect.objectContaining({ critical: 1, next14Days: 1 }),
      assignments: [expect.objectContaining({ title: "Obligatorisk øving" })],
      mandatoryActivities: [expect.objectContaining({ title: "Obligatorisk øving" })],
      next14Days: [expect.objectContaining({ url: expect.stringContaining("assignments/1") })],
      coverage: [expect.objectContaining({ course: "ZZZ1001", stale: true })]
    }));
    const second = await service.briefing({ markSeen: false });
    expect(second).toEqual(expect.objectContaining({ changes: [] }));
    database.close();
  });

  it("paginates changes without repeating complete change objects under every course", async () => {
    const database = new StudyDatabase(":memory:");
    const course = database.upsertCourse({ canvasId: "1", code: "TEST1000", name: "Test", state: "current", canvasUrl: "https://canvas.example.edu/courses/1" });
    for (let index = 0; index < 5; index += 1) database.recordChange({ courseId: course.id, entityType: "document", entityId: `d${index}`, changeType: "changed", title: `Change ${index}` });
    database.setMeta("canvas_auth_state", "authenticated");
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/briefing-pagination"));
    const result = await service.briefing({ since: "2020-01-01", markSeen: false, limit: 2, offset: 1 });
    expect(result).toEqual(expect.objectContaining({ pagination: expect.objectContaining({ offset: 1, limit: 2, returned: 2, total: 5, hasMore: true }) }));
    expect((result.courses as Array<Record<string, unknown>>)[0]).not.toHaveProperty("changes");
    database.close();
  });
});
