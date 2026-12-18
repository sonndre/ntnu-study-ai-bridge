import { DateTime } from "luxon";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { classifyStudyChanges, importantWarningMessages, notificationBatch, warningFingerprint } from "../src/briefing.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { appPaths } from "../src/paths.js";
import { StudyService } from "../src/service.js";

function briefingFixture(size: number) {
  const db = new StudyDatabase(":memory:");
  onTestFinished(() => db.close());
  const course = db.ensureManualCourse("ZZZ1026", "Synthetic lab");
  db.setMeta("canvas_auth_state", "authenticated");
  const add = (title: string, entityType = "document") =>
    db.recordChange({ courseId: course.id, entityType, entityId: title, changeType: "new", title });
  for (let i = 1; i <= size; i++) add("Sample " + i);
  const connect = () => new StudyService(db, DEFAULT_CONFIG, appPaths("test-data/briefing"));
  return { db, course, add, connect, service: connect() };
}

function ids(result: Record<string, unknown>) {
  return (result.changes as Array<{ id: number }>).map(change => change.id);
}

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

  it("delivers all 26 changes with default settings, then marks the completed briefing seen", async () => {
    const { db, service } = briefingFixture(26);
    const first = await service.briefing();
    expect(first).toMatchObject({
      cursorAdvanced: false, pagination: { returned: 25, total: 26, hasMore: true, nextOffset: 25 }
    });
    expect(db.getMeta("last_briefing_change_id")).toBeNull();
    expect(db.getMeta("last_briefing_at")).toBeNull();
    const second = await service.briefing({ offset: 25 });
    expect(second).toMatchObject({
      cursorAdvanced: true, pagination: { returned: 1, total: 26, hasMore: false, nextOffset: null }
    });
    expect(new Set([...ids(first), ...ids(second)]).size).toBe(26);
    expect(db.getMeta("last_briefing_change_id")).toBe("26");
    expect(ids(await service.briefing())).toEqual([]);
  });

  it("holds priority order across pages and leaves a new high-priority change for the next briefing", async () => {
    const { db, service, add } = briefingFixture(26);
    const first = await service.briefing();
    add("Unexpected assessment", "assignment");
    const last = await service.briefing({ offset: 25 });
    expect(last.since).toBe(first.since);
    const delivered = [...ids(first), ...ids(last)];
    expect(delivered).toHaveLength(26);
    expect(new Set(delivered).size).toBe(26);
    expect(delivered).not.toContain(27);
    expect(db.getMeta("last_briefing_change_id")).toBe("26");
    expect(await service.briefing()).toMatchObject({ cursorAdvanced: true, changes: [{ id: 27 }] });
    expect(ids(await service.briefing())).toEqual([]);
  });

  it("keeps previews separate and never advances the default cursor from a date-filtered view", async () => {
    const { db, service, add } = briefingFixture(26);
    const first = await service.briefing({ markSeen: false });
    add("New announcement", "announcement");
    const second = await service.briefing({ markSeen: false, offset: 25 });
    expect(second.cursorAdvanced).toBe(false);
    expect(new Set([...ids(first), ...ids(second)]).size).toBe(26);
    expect(db.getMeta("last_briefing_at")).toBeNull();
    expect((await service.briefing({ since: "tomorrow" })).cursorAdvanced).toBe(false);
    expect(db.getMeta("last_briefing_change_id")).toBeNull();
    const start = await service.briefing();
    const preview = await service.briefing({ markSeen: false, limit: 100 });
    expect(ids(preview)).toHaveLength(27);
    expect(db.getMeta("last_briefing_change_id")).toBeNull();
    const end = await service.briefing({ offset: 25 });
    expect(end.cursorAdvanced).toBe(true);
    expect([...ids(start), ...ids(end)]).toEqual(ids(preview));
  });

  it("requires continuous delivery, even after retries, offset jumps or a server restart", async () => {
    const { db, service, connect } = briefingFixture(51);
    expect((await service.briefing({ offset: 50 })).cursorAdvanced).toBe(false);
    await service.briefing();
    expect((await service.briefing({ offset: 50 })).cursorAdvanced).toBe(false);
    expect((await service.briefing({ offset: 1000 })).cursorAdvanced).toBe(false);
    const middle = await service.briefing({ offset: 25 });
    expect(ids(await service.briefing({ offset: 25 }))).toEqual(ids(middle));
    expect((await connect().briefing({ offset: 50 })).cursorAdvanced).toBe(false);
    expect(db.getMeta("last_briefing_change_id")).toBeNull();
    expect((await service.briefing({ offset: 50 })).cursorAdvanced).toBe(true);
    expect(db.getMeta("last_briefing_change_id")).toBe("51");
  });

  it("ranks more than 500 changes, skips maintenance and no-op rows and breaks timestamp ties consistently", async () => {
    const { db, course, service, add } = briefingFixture(502);
    const file = { content_hash: "identical" };
    db.recordChange({ courseId: course.id, entityType: "file", entityId: "file", title: "No change",
      changeType: "changed", before: file, after: file });
    add("Priority notice", "announcement");
    db.recordChange({ courseId: course.id, entityType: "document", entityId: "internal",
      title: "Internal", changeType: "index_maintenance" });
    db.raw.prepare("UPDATE changes SET detected_at=?").run(new Date().toISOString());
    const delivered: number[] = [];
    for (let offset = 0; offset <= 500; offset += 100) {
      const page = await service.briefing({ offset, limit: 100 });
      expect(page.pagination).toMatchObject({ total: 503, hasMore: offset < 500 });
      expect(page.cursorAdvanced).toBe(offset === 500);
      delivered.push(...ids(page));
    }
    expect(delivered).toEqual([504, ...Array.from({ length: 502 }, (_, i) => 502 - i)]);
    expect(ids(await service.briefing())).toEqual([]);
    expect(service.recentChanges("1 day ago", [], 0, 1000).length).toBeLessThanOrEqual(500);
  });

  it("does not rewind the shared cursor when another service finishes a newer briefing first", async () => {
    const { db, service, connect, add } = briefingFixture(26);
    await service.briefing();
    add("Interleaved change");
    expect((await connect().briefing({ limit: 100 })).cursorAdvanced).toBe(true);
    expect((await service.briefing({ offset: 25 })).cursorAdvanced).toBe(false);
    expect(db.getMeta("last_briefing_change_id")).toBe("27");
    expect(ids(await service.briefing())).toEqual([]);
  });

  it("preserves unread changes when a date is blank or a page cannot be prepared", async () => {
    const { db, service } = briefingFixture(1);
    await expect(service.briefing({ since: "" })).rejects.toThrow("Invalid date");
    const failure = vi.spyOn(db, "getRunningSync").mockImplementationOnce(() => { throw new Error("Synthetic read failure"); });
    await expect(service.briefing()).rejects.toThrow("Synthetic read failure");
    failure.mockRestore();
    expect(db.getMeta("last_briefing_change_id")).toBeNull();
    expect(await service.briefing()).toMatchObject({ changes: [{ id: 1 }], cursorAdvanced: true });
  });
});
