import { describe, expect, it, vi } from "vitest";
import { extractHtml } from "../src/content/html.js";
import { extractDeadlines } from "../src/content/deadline.js";
import { semanticChunks } from "../src/content/chunk.js";
import { StudyDatabase } from "../src/database.js";
import { StudyService } from "../src/service.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { appPaths } from "../src/paths.js";
import { generateDeadlineCalendar } from "../src/calendar.js";
import { mcpHandlers } from "../src/mcp.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CanvasSyncEngine } from "../src/canvas/sync.js";
import type { CanvasReadOnlyClient } from "../src/canvas/client.js";

function fixture() {
  const database = new StudyDatabase(":memory:");
  const course = database.upsertCourse({ canvasId: "101", code: "ZZZ1001", name: "Demo", state: "current", canvasUrl: "https://canvas.example.edu/courses/101" });
  const source = database.upsertSource({ courseId: course.id, type: "canvas", authority: "authoritative", title: "Canvas", rootUrl: course.canvasUrl!, canonicalUrl: course.canvasUrl!, allowedHosts: ["canvas.example.edu"], allowedPathPrefixes: ["/courses/101"] });
  const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/deadline-followup"));
  return { database, course, source, service };
}

describe("follow-up deadline and URL report", () => {
  it.each(["canvas_announcement", "canvas_discussion", "canvas_assignment", "canvas_file", "canvas_page", "ntnu_wiki", "ntnu_course_site"])("reads indexed %s by ID, source URL and canonical URL", kind => {
    const { database, course, source, service } = fixture();
    try {
      const content = "First exercise information from the indexed source.";
      const document = database.upsertDocument({ courseId: course.id, sourceId: source.id, kind, externalId: "204", title: "Demo announcement", authority: "authoritative", url: "https://canvas.example.edu/courses/101/discussion_topics/204", canonicalUrl: "https://canvas.example.edu/courses/101/announcements/204", content }, semanticChunks(content)).record;
      const handlers = mcpHandlers(service);
      for (const url of [document.url!, document.canonicalUrl!]) expect(handlers.getPage({ url })).toMatchObject({ documentId: document.id, sourceType: kind, content });
      expect(handlers.getPage({ id: document.id })).toEqual(service.read(document.id, { length: 50_000 }));
      expect(() => handlers.getPage({ url: "https://example.com/not-indexed" })).toThrow("Page not found");
    } finally { database.close(); }
  });

  it("uses Oppgave and the adjacent Tid Innlevering rather than raw assessment facts or midnight", () => {
    const page = extractHtml('<main><h4>Eksamen - Høst 2026</h4><h5>Skriftlig skoleeksamen</h5><p>Vekting 60/100 Dato 08.10.2026 Tid 09:00</p><h5>Oppgave</h5><p>Vekting 40/100 Dato Innlevering 20.11.2026 Tid Innlevering 16:00 Eksamenssystem Demo</p></main>', "https://www.ntnu.no/studier/emner/ZX%C3%981005");
    expect(extractDeadlines(page, "Europe/Oslo", "ZXØ1005")).toEqual([expect.objectContaining({ title: "Oppgave", dueAt: "2026-11-20T15:00:00.000Z", extractionMethod: "assessment", dateText: "20.11.2026 Tid Innlevering 16:00" })]);
  });

  it("keeps each assessment's own heading and time separate", () => {
    const page = extractHtml('<main><h5>Prosjektrapport</h5><p>Dato Innlevering 20.11.2026 Tid Innlevering 16:00</p><h5>Refleksjonsnotat</h5><p>Dato Innlevering 23.11.2026 Tid Innlevering 12:30</p></main>', "https://www.ntnu.no/studier/emner/TEST1000");
    expect(extractDeadlines(page).map(({ title, dueAt }) => ({ title, dueAt }))).toEqual([{ title: "Prosjektrapport", dueAt: "2026-11-20T15:00:00.000Z" }, { title: "Refleksjonsnotat", dueAt: "2026-11-23T11:30:00.000Z" }]);
  });

  it("uses the activity in the sentence and the deadline, not the earlier availability date", () => {
    const page = extractHtml('<main><p><strong>Øving 77</strong> starter 22.08 kl. 08:00, og har frist 04.09 kl. 16:00.</p></main>', "https://canvas.example.edu/courses/101/discussion_topics/204");
    page.sourceUpdatedAt = "2026-08-20T12:00:00Z";
    expect(extractDeadlines(page, "Europe/Oslo", "ZZZ1001")).toEqual([expect.objectContaining({ title: "Øving 77", dueAt: "2026-09-04T14:00:00.000Z", extractionMethod: "prose" })]);
  });

  it("does not borrow another sentence's activity or time", () => {
    const page = extractHtml('<main><p>Rapporten diskuteres på tirsdag. Husk fristen 04.09. Et møte starter kl. 16:00.</p></main>', "https://example.com/2026h/start");
    expect(extractDeadlines(page, "Europe/Oslo", "ZZZ1001")[0]).toMatchObject({ title: "ZZZ1001 — frist 04.09.", dueAt: "2026-09-04T21:59:00.000Z" });
  });

  it("persists the activity title on fresh and repeat Canvas syncs without renaming the announcement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ntnu-deadline-sync-"));
    const { database, course, service } = fixture();
    try {
      const topic = { id: 204, is_announcement: true, title: "Demo announcement", message: "<p><strong>Øving 77</strong> starter 22.08 kl. 08:00, og har frist 04.09 kl. 16:00.</p>", posted_at: "2026-08-20T12:00:00Z", html_url: `${course.canvasUrl}/discussion_topics/204` };
      const client = {
        paginate: async (endpoint: string) => endpoint.includes("only_announcements=true") ? [topic] : [],
        requestJson: async (endpoint: string) => ({ data: endpoint.endsWith("/tabs") ? [] : { name: "Demo", body: "<p>Welcome to the course.</p>" } })
      } as unknown as CanvasReadOnlyClient;
      const engine = new CanvasSyncEngine(client, database, DEFAULT_CONFIG, appPaths(root));
      for (let index = 0; index < 2; index++) {
        const runId = database.startSync({ test: index });
        const result = await engine.syncCourse(course, runId, false);
        expect(result.summary.warnings).toEqual([]);
        database.finishSync(runId, "completed");
        expect(service.upcomingDeadlines({ start: "2026-09-01", end: "2026-09-10" })).toEqual([expect.objectContaining({ title: "Øving 77", dueAt: "2026-09-04T14:00:00.000Z", extractionMethod: "prose" })]);
        expect(service.getPage(topic.html_url).title).toBe(topic.title);
        if (index === 1) expect(database.raw.prepare("SELECT COUNT(*) AS n FROM changes WHERE entity_type='deadline' AND sync_run_id=?").get(runId)).toMatchObject({ n: 0 });
      }
    } finally { database.close(); await rm(root, { recursive: true, force: true }); }
  });

  it.each(["Z", ".000Z", "+00:00"])("suppresses only an announcement copy, including equivalent %s timestamps", suffix => {
    const { database, course, service } = fixture();
    try {
      const insert = database.raw.prepare("INSERT INTO deadlines(id,course_id,title,due_at,source_type,confidence,updated_at,extraction_method) VALUES(?,?,?,?,?,?,?,?)");
      const titles = ["1. Eksempel A", "2a. Eksempel B", "2b. Eksempel C"];
      titles.forEach((title, index) => insert.run(`table-${index}`, course.id, title, "2026-09-10T14:00:00.000Z", "course_webpage", "informational", "2026-08-31", "table"));
      insert.run("duplicate-announcement", course.id, "Øving", `2026-09-10T14:00:00${suffix}`, "canvas_announcement", "authoritative", "2026-08-31", "prose");
      insert.run("earlier-announcement", course.id, "Øving 77", "2026-09-04T14:00:00Z", "canvas_announcement", "authoritative", "2026-08-31", "prose");
      insert.run("different-time", course.id, "Oppgave", "2026-09-10T15:00:00Z", "canvas_announcement", "authoritative", "2026-08-31", "prose");
      const deadlines = service.upcomingDeadlines({ start: "2026-09-01", end: "2026-09-30" });
      expect(deadlines).toHaveLength(5);
      expect(deadlines.map(row => row.title)).toEqual(expect.arrayContaining([...titles, "Øving 77", "Oppgave"]));
      expect(deadlines.some(row => row.id === "duplicate-announcement")).toBe(false);
      expect(database.raw.prepare("SELECT COUNT(*) AS n FROM deadlines").get()).toMatchObject({ n: 6 });
      expect(generateDeadlineCalendar(database).events).toBe(5);
    } finally { database.close(); }
  });

  it("requires the same course and a structured source, not just matching dates", () => {
    const { database, course, service } = fixture();
    try {
      const other = database.upsertCourse({ canvasId: "102", code: "ZZZ1002", name: "Demo B", state: "current", canvasUrl: "https://canvas.example.edu/courses/102" });
      const insert = database.raw.prepare("INSERT INTO deadlines(id,course_id,title,due_at,source_type,confidence,updated_at,extraction_method) VALUES(?,?,?,?,?,?,?,?)");
      for (const [id, kind, method] of [["announcement1", "canvas_announcement", "prose"], ["announcement2", "canvas_announcement", "prose"], ["website-prose", "course_webpage", "prose"], ["legacy-unknown", "course_webpage", null]]) insert.run(id, course.id, id, "2026-09-10T14:00:00Z", kind, "informational", "2026-08-31", method);
      insert.run("other-course", other.id, "Other course", "2026-09-10T14:00:00Z", "canvas_assignment", "authoritative", "2026-08-31", null);
      expect(service.upcomingDeadlines({ courses: [course.code], start: "2026-09-01", end: "2026-09-30" })).toHaveLength(4);
      insert.run("assignment", course.id, "Canvas assignment", "2026-09-10T16:00:00+02:00", "canvas_assignment", "authoritative", "2026-08-31", null);
      const filtered = service.upcomingDeadlines({ courses: [course.code], start: "2026-09-01", end: "2026-09-30" });
      expect(filtered).toHaveLength(3);
      expect(filtered.some(row => row.sourceType === "canvas_announcement")).toBe(false);
    } finally { database.close(); }
  });

  it("shares the same deduplication rule with the briefing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-31T10:00:00Z"));
    const { database, course, service } = fixture();
    try {
      const insert = database.raw.prepare("INSERT INTO deadlines(id,course_id,title,due_at,source_type,confidence,updated_at,extraction_method) VALUES(?,?,?,?,?,?,?,?)");
      insert.run("assessment", course.id, "Oppgave", "2026-09-10T14:00:00Z", "course_webpage", "informational", "2026-08-31", "assessment");
      insert.run("copy", course.id, "Reminder", "2026-09-10T14:00:00Z", "canvas_announcement", "authoritative", "2026-08-31", "prose");
      expect((await service.briefing({ markSeen: false })).next14Days).toEqual([expect.objectContaining({ id: "assessment", title: "Oppgave" })]);
    } finally { database.close(); vi.useRealTimers(); }
  });
});
