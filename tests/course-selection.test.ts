import path from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import type { Page, BrowserContext } from "playwright-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { appPaths, ensureAppDirectories } from "../src/paths.js";
import { AppConfigSchema, loadConfig } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { StudyService } from "../src/service.js";
import { LocalDocumentStore } from "../src/storage.js";
import { exportKnowledgeBase } from "../src/export.js";
import { semanticChunks } from "../src/content/chunk.js";
import { mcpHandlers } from "../src/mcp.js";
import { generateDeadlineCalendar } from "../src/calendar.js";

const origin = "https://canvas.example.edu";
const wiki = "https://wiki.math.ntnu.no/zzx1234/2099h/start";

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "synthetic emner Ø "));
  const paths = appPaths(root);
  await ensureAppDirectories(paths);
  const db = new StudyDatabase(paths.database);
  const evaluate = vi.fn();
  const config = AppConfigSchema.parse({ canvasBaseUrl: origin, crawlCourseWebsites: false });
  const service = new StudyService(db, config, paths, undefined, async (_paths, _url, _logger, run) =>
    run({} as BrowserContext, { evaluate } as unknown as Page));
  onTestFinished(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  function seed(canvasId: string, term: string, name: string) {
    const url = origin + "/courses/" + canvasId;
    const course = db.upsertCourse({ canvasId, code: "ZZX1234", state: term === "Old" ? "previous" : "current", name, term, canvasUrl: url });
    const source = db.upsertSource({ courseId: course.id, type: "canvas", authority: "authoritative", title: "Canvas", rootUrl: url, canonicalUrl: url });
    const content = "Synthetic spillway " + term;
    const input = { courseId: course.id, sourceId: source.id, externalId: "unit", kind: "canvas_page", title: content, content, authority: "authoritative" as const, url: wiki };
    db.upsertDocument(input, semanticChunks(content));
    db.raw.prepare("INSERT INTO deadlines(id,course_id,title,due_at,source_type,confidence,updated_at) VALUES(?,?,?,?,?,?,?)")
      .run(canvasId, course.id, content, "2099-10-01T00:00:00.000Z", "canvas_assignment", "authoritative", "2099-08-01");
    return { course, input };
  }
  return { db, service, paths, tools: mcpHandlers(service), seed, evaluate };
}

it("resolves exact Norwegian names, code and ID across tools, including repeated codes and terms", async () => {
  const { tools, db, seed } = await fixture();
  seed("701", "Old", "ZZX1234 – Første modell");
  seed("702", "Høst 2099", "ZZX1234 – Grønn energi");
  expect(tools.listCourses()).toHaveLength(1);
  expect(tools.listCourses(true)).toHaveLength(2);
  for (const input of ["zzx1234", " ZZX1234 "]) {
    expect(() => tools.courseOverview(input)).toThrow(/Ambiguous.*canvas:70[12].*canvas:70[12]/);
    expect(() => tools.search({ query: "spillway", courses: [input] })).toThrow("Ambiguous");
    expect(() => tools.deadlines({ courses: [input] })).toThrow("Ambiguous");
    expect(() => tools.schedule({ courses: [input] })).toThrow("Ambiguous");
  }
  for (const course of ["zzx1234 @ høst 2099", " GRØNN   energi ", "702", "canvas:702", origin + "/courses/702/"]) {
    expect(tools.courseOverview(course).course).toMatchObject({ canvasId: "702" });
    expect(tools.search({ query: "spillway", courses: [course] })).toMatchObject([{ canvasId: "702", term: "Høst 2099" }]);
    expect(tools.findSources({ query: "spillway", course })).toMatchObject([{ canvasId: "702", url: wiki }]);
    expect(tools.changes({ since: "2000-01-01", courses: [course] })).toMatchObject([{ canvasId: "702" }]);
    expect(tools.deadlines({ courses: [course], start: "2099-09-01", end: "2099-11-01" })).toMatchObject([{ canvasId: "702" }]);
    expect(generateDeadlineCalendar(db, [course]).events).toBe(1);
  }
  expect(() => tools.getPage({ url: wiki })).toThrow("Multiple documents");
  for (const bad of ["ZZX", "ZZX123%", "energi", "ZZX1234 @ Else", "https://example.com/courses/702"]) {
    expect(() => tools.courseOverview(bad)).toThrow("Course not found");
  }
  seed("703", "Høst 2099", "Grønn energi");
  expect(() => tools.courseOverview("zzx1234 @ høst 2099")).toThrow("Ambiguous");
  expect(() => tools.courseOverview("grønn energi")).toThrow("Ambiguous");
});

it("retains absent courses, marks stale results on disconnect and separates new enrollments from content sync", async () => {
  const { db, service, paths, evaluate, tools } = await fixture();
  const result = await service.refreshCourses();
  expect(result).toMatchObject({ refreshed: false, courses: [], error: expect.stringContaining("study_begin_login") });
  expect(evaluate).not.toHaveBeenCalled();
  await mkdir(paths.browserProfile);
  const reply = (courses: unknown[]) => ({ status: 200, headers: { "content-type": "application/json" }, url: origin + "/api/v1/courses", text: JSON.stringify(courses) });
  const old = { id: 701, course_code: "ZZX1234", name: "Former title" };
  evaluate.mockResolvedValueOnce(reply([old]));
  expect(await service.refreshCourses()).toMatchObject({ refreshed: true, newCanvasIds: ["701"] });
  evaluate.mockResolvedValueOnce(reply([{ ...old, name: "Renamed" }, { id: 702, course_code: "ZZX2222", name: "Demo" }]));
  expect(await service.refreshCourses()).toMatchObject({ newCanvasIds: ["702"] });
  expect(tools.courseOverview("renamed").course).toMatchObject({ canvasId: "701", lastSynchronized: null });
  expect(() => tools.courseOverview("Former title")).toThrow();
  evaluate.mockResolvedValueOnce(reply([]));
  expect(await service.refreshCourses()).toMatchObject({ refreshed: true, courses: [{ enrollment: "cached_only" }, { enrollment: "cached_only" }] });
  const snapshot = db.getMeta("canvas_roster");
  evaluate.mockRejectedValue(new Error("disconnected"));
  expect(await service.refreshCourses()).toMatchObject({ refreshed: false, courses: [{ rosterStale: true }, { rosterStale: true }] });
  expect(db.getMeta("canvas_roster")).toBe(snapshot);
  expect(db.getLease("canvas-browser")).toBeNull();
  expect(db.getMeta("last_successful_canvas_sync")).toBeNull();
});

it("binds a manual website to a specific term and never needs a URL for Canvas selection", async () => {
  const { tools, paths, service, seed } = await fixture();
  seed("201", "Old", "Sample A");
  seed("202", "New", "Sample B");
  await expect(service.addSource("ZZX1234", wiki)).rejects.toThrow("Ambiguous");
  await expect(service.addSource("ZZX9999", "file:///invalid")).rejects.toThrow();
  expect(tools.listCourses(true)).toHaveLength(2);
  await service.addSource("Sample B", wiki);
  await service.addSource("202", wiki);
  expect((await loadConfig(paths)).courses).toMatchObject([{ course: "CANVAS:202", sources: [{ root: wiki }] }]);
  expect(tools.courseSources("201")).toHaveLength(1);
  expect(tools.courseSources("202")).toHaveLength(2);
  const manual = await service.addSource("ZZX9999", wiki);
  expect(manual.course).toBe("ZZX9999");
  expect((await loadConfig(paths)).courses[1]?.course).toBe("MANUAL:ZZX9999");
  service.database.markSourceSynced(String(tools.courseSources("ZZX9999")[0]!.id));
  expect(tools.listCourses().find(c => c.code === "ZZX9999")).toMatchObject({ canvasId: null, enrollment: "manual", syncStatus: "complete" });
  expect(tools.courseOverview("ZZX9999").course).toMatchObject({ syncStatus: "complete" });
  expect((await tools.status()).canvas).toMatchObject({ lastContentRefresh: null });
});

it("contains local paths and limits a single-term export to its files, events and changes", async () => {
  const { db, seed, paths } = await fixture();
  seed("201", "Old", "Synthetic");
  const { course, input } = seed("202", "New", "Synthetic");
  const store = new LocalDocumentStore(paths, db);
  await expect(store.saveDocument(course, input, [], { relativePath: "../../outside.md" })).rejects.toThrow("outside");
  const target = path.join(paths.exports, "Semester Ø");
  await exportKnowledgeBase(db, paths, { course: "202", output: target });
  for (const file of ["recent-changes.md", "deadlines.ics", "deadlines.md"]) {
    const content = await readFile(path.join(target, file), "utf8");
    expect(content).toContain("spillway New");
    expect(content).not.toContain("spillway Old");
  }
  await expect(exportKnowledgeBase(db, paths, { all: true, output: target, zip: true })).rejects.toThrow();
});

it("repairs old listing timestamps while preserving source-backed syncs and indexed text", async () => {
  const { db, seed, tools } = await fixture();
  const { course } = seed("701", "Old", "Former");
  seed("702", "New", "Current");
  db.raw.exec(`
    UPDATE courses SET last_synced_at='2099-01-01';
    UPDATE sources SET last_synced_at='2098-01-01' WHERE course_id=(SELECT id FROM courses WHERE canvas_id='702');
    DELETE FROM schema_migrations WHERE version=8;
  `);
  db.migrate();
  db.migrate();
  expect(db.findCourse("701")?.lastSyncedAt).toBeNull();
  expect(db.findCourse("702")?.lastSyncedAt).toBe("2098-01-01");
  db.upsertCourse({ ...course, canvasId: "701", canvasUrl: origin + "/courses/701", code: "ZZX7777" });
  expect(tools.search({ query: "spillway", courses: ["ZZX7777"] })).toMatchObject([{ canvasId: "701" }]);
  expect(tools.search({ query: "spillway", courses: ["ZZX1234"] })).toMatchObject([{ canvasId: "702" }]);
  expect(tools.search({ query: "spillway" })).toHaveLength(2);
});

it("monitors an entirely undated roster on a fresh profile without calling the courses current", async () => {
  const { service, paths, evaluate } = await fixture();
  await mkdir(paths.browserProfile);
  const courses = [
    { id: 11, name: "Flow", course_code: "ZZX1234" },
    { id: 12, name: "Tides", course_code: "ZZX2234" },
    { id: 13, name: "Old", course_code: "ZZX3234", concluded: true }
  ];
  evaluate.mockImplementation(async (_operation, { target }) => {
    const pathname = new URL(target).pathname;
    const data = pathname === "/api/v1/courses" ? courses : [];
    return { status: pathname.endsWith("/front_page") ? 404 : 200, headers: { "content-type": "application/json" }, url: target, text: JSON.stringify(data) };
  });
  const sync = await service.sync({ downloadFiles: false, crawlWebsites: false });
  expect(sync.warnings).toEqual([]);
  expect(sync.courses.map(c => c.selector).sort()).toEqual(["canvas:11", "canvas:12"]);
  expect(service.listCourses().map(c => c.state)).toEqual(["unknown", "unknown"]);
  expect((await service.status()).courseCounts).toMatchObject({ current: 0, unknown: 2, previous: 1, monitored: 2 });
  service.config.monitorCourseStates = ["current", "upcoming"];
  expect((await service.sync()).courses).toEqual([]);
  expect((await service.sync({ courses: ["Flow"] })).courses).toMatchObject([{ selector: "canvas:11" }]);
});

it("separates recent partial Canvas content from a full pass, an empty attempt and a roster refresh", async () => {
  const { db, service, tools, paths, evaluate } = await fixture();
  await mkdir(paths.browserProfile);
  let mode: "partial" | "full" | "blocked" | "expired" = "partial";
  const row = { id: 71, course_code: "ZZX1071", name: "Synthetic basin" };
  evaluate.mockImplementation(async (_operation, { target }) => {
    const p = new URL(target).pathname;
    const roster = p === "/api/v1/courses";
    const data = roster ? [row] : p.endsWith("/71") ? row : [];
    const status = roster ? 200 : mode === "blocked" ? 403 : mode === "expired" && p.endsWith("/modules") ? 401
      : mode === "partial" && p.endsWith("/files") ? 403 : p.endsWith("/front_page") ? 404 : 200;
    return { status, headers: { "content-type": "application/json" }, url: target, text: JSON.stringify(data) };
  });
  const sync = () => service.sync({ downloadFiles: false, crawlWebsites: false });
  await service.refreshCourses();
  const initial = await tools.briefing({ mark_seen: false });
  expect(initial.coverage).toMatchObject([{ syncStatus: "never", lastSynchronized: null }]);
  expect(JSON.stringify(initial.health)).not.toContain("older than 24 hours");
  mode = "blocked";
  await sync();
  expect(tools.listCourses()).toMatchObject([{ syncStatus: "never", lastSynchronized: null }]);
  mode = "partial";
  const partial = await sync();
  expect(partial.warnings).toMatchObject([{ message: expect.stringContaining("403") }]);
  const stamp = tools.listCourses()[0]!.lastSynchronized as string;
  expect(Date.parse(stamp)).toBeGreaterThanOrEqual(Date.parse(partial.startedAt));
  expect(Date.parse(stamp)).toBeLessThanOrEqual(Date.parse(partial.completedAt));
  const evidence = { syncStatus: "partial", lastSynchronized: stamp, lastCompleteSync: null };
  expect(tools.courseSources("canvas:71")).toMatchObject([evidence]);
  expect(tools.courseOverview("canvas:71")).toMatchObject({ course: evidence, sources: [evidence] });
  expect(await tools.briefing({ mark_seen: false })).toMatchObject({
    coverage: [{ ...evidence, stale: false }],
    health: { canvasRefreshStatus: "partial", lastCanvasRefresh: stamp, lastSuccessfulCanvasRefresh: null }
  });
  expect((await tools.status()).canvas).toMatchObject({ lastContentRefresh: stamp, contentRefreshStatus: "partial", lastSuccessfulRefresh: null });
  mode = "expired";
  await sync();
  await service.refreshCourses();
  expect(tools.listCourses()).toMatchObject([evidence]);
  mode = "full";
  await sync();
  const full = tools.listCourses()[0]!;
  expect(full.syncStatus).toBe("complete");
  expect(full.lastCompleteSync).toEqual(full.lastSynchronized);
  const lastSuccess = db.getMeta("last_successful_canvas_sync");
  expect(lastSuccess).toBeTruthy();
  mode = "partial";
  await sync();
  expect(tools.listCourses()).toMatchObject([{ syncStatus: "partial", lastCompleteSync: full.lastCompleteSync }]);
  expect(db.getMeta("last_successful_canvas_sync")).toBe(lastSuccess);
});

it("recovers 1.3.0 partial times by Canvas ID without promoting other terms, website runs or aborted attempts", async () => {
  const { db, seed, tools } = await fixture();
  seed("701", "Term A", "Synthetic A");
  seed("702", "Term B", "Synthetic B");
  const older = new Date(Date.now() - 26 * 3600_000).toISOString();
  const recent = new Date().toISOString();
  function legacy(id: string, completedAt: string, canvas: Record<string, number>, failed = false) {
    const warnings = [{ course: "ZZX1234", source: "Canvas", message: "Synthetic listing 403" }];
    const courses = [{ course: "ZZX1234", selector: "canvas:" + id, canvas, websites: {}, warnings }];
    db.finishSync(db.startSync({ courses: ["canvas:" + id] }), failed ? "failed" : "completed", { completedAt, courses, warnings });
  }
  legacy("701", older, { overview: 1 });
  legacy("702", recent, { overview: 1 });
  legacy("701", recent, {}, false);
  legacy("701", recent, { overview: 0, modules: 0, files: 1 });
  legacy("701", recent, { overview: 1 }, true);
  expect((await tools.status()).warnings).toEqual(expect.arrayContaining([
    expect.objectContaining({ selector: "canvas:701", message: "Synthetic listing 403" }),
    expect.objectContaining({ selector: "canvas:702", message: "Synthetic listing 403" })
  ]));
  expect(tools.courseSources("canvas:701")).toMatchObject([{ syncStatus: "partial", lastSynchronized: older }]);
  expect(tools.courseSources("canvas:702")).toMatchObject([{ syncStatus: "partial", lastSynchronized: recent }]);
  const { coverage } = await tools.briefing({ mark_seen: false });
  expect(coverage).toEqual(expect.arrayContaining([
    expect.objectContaining({ selector: "canvas:701", stale: true }),
    expect.objectContaining({ selector: "canvas:702", stale: false })
  ]));
  expect(db.getMeta("last_successful_canvas_sync")).toBeNull();
});

it("continues after a restricted page and resolves permitted file references only in this course", async () => {
  const { service, paths, evaluate, tools } = await fixture();
  await mkdir(paths.browserProfile);
  const row = { id: 31, course_code: "ZZX1031", name: "Synthetic sample" };
  const root = "/api/v1/courses/31";
  const requests: string[] = [];
  evaluate.mockImplementation(async (_operation, { target }) => {
    const p = new URL(target).pathname;
    requests.push(p);
    const suffix = p.slice(root.length);
    const replies: Record<string, unknown> = {
      "": row, "/pages": [{ url: "private" }, { url: "lab" }],
      "/pages/lab": { page_id: 7, title: "Synthetic lab", body:
        '<p>Calibration</p><a href="/courses/32/files/42">Other term</a> <a href="/files/41">Notes</a>' },
      "/modules": [{ id: 1, name: "Synthetic module" }],
      "/modules/1/items": [{ id: 5, type: "File", content_id: 40, title: "Synthetic sheet" }],
      "/files/40": { id: 40, filename: "sample.txt" }
    };
    const data = p === "/api/v1/courses" ? [row] : replies[suffix] ?? [];
    const status = ["/files", "/files/41", "/pages/private"].includes(suffix) ? 403 : suffix === "/front_page" ? 404 : 200;
    return { status, headers: { "content-type": "application/json" }, url: target, text: JSON.stringify(data) };
  });
  const run = await service.sync({ downloadFiles: false, crawlWebsites: false });
  expect(run.courses).toMatchObject([{ canvas: { pages: 1, files: 1 }, canvasRefresh: { status: "partial" } }]);
  expect(requests.filter(p => p.includes("/files/")).sort()).toEqual([root + "/files/40", root + "/files/41"]);
  expect(tools.search({ query: "calibration", courses: ["ZZX1031"] })).toHaveLength(1);
  expect(run.warnings.filter(w => w.message.includes("403"))).toHaveLength(3);
});
