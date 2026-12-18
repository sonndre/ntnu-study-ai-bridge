import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasReadOnlyClient } from "../src/canvas/client.js";
import { CanvasAuthenticationError, CanvasNetworkError } from "../src/canvas/errors.js";
import { CanvasSyncEngine, classifyCanvasCourse, normalizeCourseCode } from "../src/canvas/sync.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { appPaths } from "../src/paths.js";

const origin = "https://canvas.example.edu";
const config = { ...DEFAULT_CONFIG, canvasBaseUrl: origin };
const first = { id: "9007199254740993", name: "Synthetic streams", course_code: "DØM1000_2029", term: { name: "Spring", start_at: "2099-01-01" } };
const second = { id: 88, name: "Synthetic archives", course_code: "DØM1000", workflow_state: "completed" };
const page = (data: unknown, link?: string) => ({
  status: 200, url: origin + "/api/v1/courses", redirected: false, statusText: "OK",
  headers: { "content-type": "application/json", LiNk: link },
  text: "while(1);" + JSON.stringify(data)
});
const databases: StudyDatabase[] = [];
function fixture() {
  const evaluate = vi.fn();
  const db = new StudyDatabase(":memory:");
  databases.push(db);
  const client = new CanvasReadOnlyClient({} as BrowserContext, { evaluate } as unknown as Page, origin);
  const engine = new CanvasSyncEngine(client, db, config, appPaths("never-written"));
  return { evaluate, db, engine, client };
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Canvas course roster", () => {
  it("follows opaque Link cursors, deduplicates by exact ID and separates roster from content freshness", async () => {
    const { evaluate, db, engine } = fixture();
    const next = origin + "/api/v1/courses.json?opaque=%2B%2F%3D";
    evaluate.mockResolvedValueOnce(page([first], "<" + next + '>; type="application/json"; rel="NEXT"'))
      .mockResolvedValueOnce(page([second, { ...first, name: "Synthetic rename" }]));
    const courses = await engine.discoverCourses();
    const request = new URL(evaluate.mock.calls[0]![1].target);
    expect(request.pathname).toBe("/api/v1/courses");
    expect(request.searchParams.getAll("include[]")).toEqual(["term", "concluded"]);
    expect(request.searchParams.getAll("state[]")).toEqual(["available", "completed"]);
    expect(evaluate.mock.calls[1]![1]).toEqual({ target: next, requestMethod: "GET" });
    expect(courses).toMatchObject([
      { canvasId: first.id, name: "Synthetic rename", state: "upcoming", term: "Spring", code: "DØM1000", lastSyncedAt: null },
      { canvasId: "88", state: "previous", code: "DØM1000" }
    ]);
    expect(JSON.parse(db.getMeta("canvas_roster")!)).toMatchObject({ ids: [first.id, "88"] });

    evaluate.mockResolvedValueOnce(page([{ ...first, name: "New title", course_code: "DØM2000" }]));
    const refreshed = await engine.discoverCourses();
    expect(refreshed[0]).toMatchObject({ id: courses[0]!.id, name: "New title", code: "DØM2000" });
    expect(db.listCourses(true)).toHaveLength(2);
    expect(JSON.parse(db.getMeta("canvas_roster")!).ids).toEqual([first.id]);
  });

  it("preserves a prior complete snapshot when page two disconnects or contains an invalid ID", async () => {
    const { evaluate, db, engine } = fixture();
    const link = '<?page=opaque>; rel="next"';
    evaluate.mockResolvedValueOnce(page([second]));
    await engine.discoverCourses();
    const stamp = db.getMeta("canvas_roster");
    evaluate.mockResolvedValueOnce(page([first], link)).mockRejectedValueOnce(new Error("Failed to fetch"));
    await expect(engine.discoverCourses()).rejects.toBeInstanceOf(CanvasNetworkError);
    for (const badId of ["../escape", undefined, Number.MAX_SAFE_INTEGER + 1]) {
      evaluate.mockResolvedValueOnce(page([first], link)).mockResolvedValueOnce(page([{ id: badId }]));
      await expect(engine.discoverCourses()).rejects.toThrow(/invalid ID/);
    }
    expect(db.getMeta("canvas_roster")).toBe(stamp);
    expect(db.listCourses(true)).toMatchObject([{ canvasId: "88" }]);
  });

  it("rolls back all updates if SQLite rejects the last course", async () => {
    const { evaluate, db, engine } = fixture();
    db.raw.exec("CREATE TRIGGER reject_course BEFORE INSERT ON courses WHEN NEW.canvas_id='88' BEGIN SELECT RAISE(ABORT,'test failure'); END");
    evaluate.mockResolvedValueOnce(page([first, second]));
    await expect(engine.discoverCourses()).rejects.toThrow("test failure");
    expect(db.listCourses(true)).toEqual([]);
    expect(db.getMeta("canvas_roster")).toBeFalsy();
  });

  it.each([
    ['<https://another.example.edu/api/v1/courses>; rel="next"', /origin/],
    ['</api/v1/users>; rel="next"', /changed endpoints/],
    ['<broken; rel="next"', /invalid pagination/],
    ['<?page=x>; rel=next, <?page=y>; rel="next"', /conflicting/],
    ['<?page=x>; rel="next"', /loop/]
  ] as const)("rejects unsafe or broken pagination %s", async (link, message) => {
    const { evaluate, db, engine } = fixture();
    evaluate.mockResolvedValue(page([first], link));
    await expect(engine.discoverCourses()).rejects.toThrow(message);
    expect(db.listCourses(true)).toEqual([]);
    expect(evaluate.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("does not mistake JSON about login for an expired session and reports real auth loss", async () => {
    const { evaluate, engine, db } = fixture();
    evaluate.mockResolvedValueOnce(page([{ ...first, name: "Synthetic FEIDE login tutorial" }]));
    expect((await engine.discoverCourses())[0]!.name).toContain("login");
    evaluate.mockResolvedValueOnce({ ...page([]), status: 401 });
    await expect(engine.discoverCourses()).rejects.toBeInstanceOf(CanvasAuthenticationError);
    expect(db.listCourses(true)).toHaveLength(1);
  });

  it("respects date restrictions without losing earlier names or probing course content", async () => {
    const { evaluate, engine } = fixture();
    evaluate.mockResolvedValueOnce(page([first])).mockResolvedValueOnce(page([{ id: first.id, access_restricted_by_date: true }]));
    await engine.discoverCourses();
    const [course] = await engine.discoverCourses();
    expect(course).toMatchObject({ code: "DØM1000", name: first.name, state: "unknown" });
    const result = await engine.syncCourse(course!, "test", true);
    expect(result.summary.warnings[0]?.message).toMatch(/restricted/);
    expect(evaluate).toHaveBeenCalledTimes(2);
  });
});

describe("Term interpretation", () => {
  const now = new Date("2030-06-01T13:00:00Z");
  it.each([
    [{}, "unknown"],
    [{ start_at: "unavailable" }, "unknown"],
    [{ start_at: "2031-01-01", end_at: "2029-01-01" }, "unknown"],
    [{ term: { start_at: "2031-01-01" } }, "upcoming"],
    [{ start_at: "2030-01-01", term: { start_at: "2031-01-01" } }, "current"],
    [{ term: { end_at: "2029-12-31" } }, "previous"],
    [{ concluded: true, start_at: "2031-01-01" }, "previous"],
    [{ enrollments: [{ enrollment_state: "completed" }] }, "previous"],
    [{ enrollments: [{ enrollment_state: "completed" }, { enrollment_state: "active" }], end_at: "2030-07-01" }, "current"]
  ])("classifies %j as %s", (raw, state) => {
    expect(classifyCanvasCourse(raw, now)).toBe(state);
  });
  it("does not take a substring, invent a code or guess among combined codes", () => {
    expect(normalizeCourseCode("XDEMO12345")).toBe("XDEMO12345");
    expect(normalizeCourseCode("abc1234 / def2345")).toBe("ABC1234 / DEF2345");
    expect(normalizeCourseCode("", "Høst – TØY1000")).toBe("TØY1000");
    expect(normalizeCourseCode("Høst2029", "TØY1000")).toBe("TØY1000");
  });
});

describe("Canvas retrieval boundaries", () => {
  it("issues a same-origin, uncached browser GET with exact ID support and no automatic redirects", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("while(1);" + JSON.stringify([first]), {
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetch);
    const { evaluate, engine } = fixture();
    evaluate.mockImplementation((action, args) => action(args));
    expect((await engine.discoverCourses())[0]?.canvasId).toBe(first.id);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining(origin + "/api/v1/courses?"), expect.objectContaining({
      method: "GET", credentials: "same-origin", cache: "no-store", redirect: "manual",
      headers: { accept: "application/json+canvas-string-ids" }
    }));
  });

  it("aborts a mid-course session failure without recording fresh content", async () => {
    const { evaluate, db, engine } = fixture();
    evaluate.mockResolvedValueOnce(page([first])).mockResolvedValueOnce({ ...page([]), status: 401 });
    const [course] = await engine.discoverCourses();
    await expect(engine.syncCourse(course!, "test", false)).rejects.toBeInstanceOf(CanvasAuthenticationError);
    expect(db.getCourse(course!.id)?.lastSyncedAt).toBeNull();
  });

  it("enforces streamed download limits and rejects HTML and untrusted redirects", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("oversized"))
      .mockResolvedValueOnce(new Response("sign in", { headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(Response.redirect("https://untrusted.example.edu/file"))
      .mockResolvedValueOnce(Response.redirect("http://synthetic.canvas-user-content.com/file"));
    vi.stubGlobal("fetch", fetch);
    const client = new CanvasReadOnlyClient({ cookies: async () => [] } as unknown as BrowserContext, {} as Page, origin);
    for (const message of [/limit/, /HTML/, /untrusted/, /untrusted/]) {
      await expect(client.requestBinary("/files/42/download", 5)).rejects.toThrow(message);
    }
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls.every(([, init]) => init.method === "GET" && init.redirect === "manual")).toBe(true);
  });

  it("does not download locked files or treat incomplete course sync as fresh", async () => {
    const { evaluate, db, engine, client } = fixture();
    const root = await mkdtemp(path.join(tmpdir(), "synthetic Canvas "));
    try {
      evaluate.mockResolvedValueOnce(page([first]));
      const [course] = await engine.discoverCourses();
      const runId = db.startSync({ test: true });
      const binary = vi.spyOn(client, "requestBinary");
      vi.spyOn(client, "paginate").mockImplementation(async endpoint => endpoint.includes("/files?") ? [
        { id: 42, locked_for_user: true, filename: "synthetic.pdf", url: origin + "/files/42/download" }
      ] : []);
      vi.spyOn(client, "requestJson").mockImplementation(async endpoint => ({
        data: endpoint.endsWith("/tabs") ? [] : { name: first.name }, status: 200, url: origin, headers: {}
      }));
      const content = new CanvasSyncEngine(client, db, config, appPaths(root));
      const { summary } = await content.syncCourse(course!, runId, true);
      expect(summary.warnings).toMatchObject([{ message: "Skipped a restricted Canvas file." }]);
      expect(binary).not.toHaveBeenCalled();
      expect(db.getCourse(course!.id)?.lastSyncedAt).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retries an updated file after metadata-only sync and failed downloads, even with an old copy on disk", async () => {
    const { evaluate, db, engine, client } = fixture();
    const root = await mkdtemp(path.join(tmpdir(), "synthetic downloads "));
    try {
      evaluate.mockResolvedValueOnce(page([first]));
      const [course] = await engine.discoverCourses();
      const file = { id: 78, filename: "synthetic.txt", size: 12, updated_at: "2030-06-01T00:00:00Z", url: origin + "/files/78/download" };
      const binary = vi.spyOn(client, "requestBinary").mockRejectedValue(new Error("Synthetic simulated failure"));
      vi.spyOn(client, "paginate").mockImplementation(async endpoint => endpoint.includes("/files?") ? [file] : []);
      vi.spyOn(client, "requestJson").mockImplementation(async endpoint => ({
        data: endpoint.endsWith("/tabs") ? [] : { name: first.name }, status: 200, url: origin, headers: {}
      }));
      const content = new CanvasSyncEngine(client, db, config, appPaths(root));
      const sync = async (enabled: boolean) => {
        const id = db.startSync({ test: true });
        await content.syncCourse(course!, id, enabled);
        db.finishSync(id, "completed");
      };
      await sync(false);
      db.raw.exec("UPDATE files SET local_path='old-fixture.txt',metadata_json='{}'");
      file.updated_at = "2030-06-02T00:00:00Z";
      await sync(false);
      expect(binary).not.toHaveBeenCalled();
      await sync(true);
      await sync(true);
      expect(binary).toHaveBeenCalledTimes(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
