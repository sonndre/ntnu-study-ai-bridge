import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasAuthenticationError } from "../src/canvas/errors.js";
import { CanvasSyncEngine } from "../src/canvas/sync.js";

const browser = vi.hoisted(() => ({
  interactiveLogin: vi.fn(),
  checkCanvasAuthentication: vi.fn(),
  logoutCanvas: vi.fn(),
  withCanvasPage: vi.fn()
}));

vi.mock("../src/canvas/browser.js", () => browser);

import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { appPaths, ensureAppDirectories } from "../src/paths.js";
import { StudyService } from "../src/service.js";

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for asynchronous login state");
}

describe("Claude-only Canvas login", () => {
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    vi.clearAllMocks();
    browser.checkCanvasAuthentication.mockResolvedValue(false);
    browser.logoutCanvas.mockResolvedValue(undefined);
    browser.withCanvasPage.mockResolvedValue(undefined);
  });

  it("returns immediately, reports progress, prevents duplicate browsers, and starts the initial sync", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-login-"));
    const paths = appPaths(root);
    await ensureAppDirectories(paths);
    const firstDatabase = new StudyDatabase(paths.database);
    const secondDatabase = new StudyDatabase(paths.database);
    let completeLogin!: () => void;
    const pendingLogin = new Promise<void>((resolve) => { completeLogin = resolve; });
    browser.interactiveLogin.mockImplementation(async (receivedPaths, _baseUrl, _logger, _timeout, onBrowserOpened) => {
      await mkdir(receivedPaths.browserProfile, { recursive: true });
      onBrowserOpened?.();
      await pendingLogin;
    });
    const first = new StudyService(firstDatabase, { ...DEFAULT_CONFIG, crawlCourseWebsites: false }, paths);
    const second = new StudyService(secondDatabase, { ...DEFAULT_CONFIG, crawlCourseWebsites: false }, paths);

    expect(first.beginLogin()).toEqual(expect.objectContaining({ started: true, state: "starting_browser" }));
    expect(second.beginLogin()).toEqual(expect.objectContaining({ started: false }));
    await waitFor(() => firstDatabase.getMeta("canvas_login_state") === "waiting_for_user");
    completeLogin();
    await waitFor(() => firstDatabase.getMeta("canvas_login_state") === "authenticated");
    await waitFor(() => Number((firstDatabase.raw.prepare("SELECT COUNT(*) AS count FROM sync_runs WHERE json_extract(scope_json,'$.trigger')='post_login' AND status='completed'").get() as Record<string, unknown>).count) === 1);
    expect(browser.interactiveLogin).toHaveBeenCalledTimes(1);
    firstDatabase.close();
    secondDatabase.close();
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    "Login browser was closed before Canvas authentication completed",
    "Timed out waiting for FEIDE login"
  ])("records an actionable login failure: %s", async (message) => {
    const database = new StudyDatabase(":memory:");
    browser.interactiveLogin.mockRejectedValueOnce(new CanvasAuthenticationError(message));
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/login-failure"));
    expect(service.beginLogin()).toEqual(expect.objectContaining({ started: true }));
    await waitFor(() => database.getMeta("canvas_login_state") === "failed");
    expect(database.getMeta("canvas_login_error")).toContain(message);
    expect(database.getLease("canvas-login")).toBeNull();
    database.close();
  });

  it("retains indexed courses and refreshes what it can when Canvas authentication has expired", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-expired-"));
    const paths = appPaths(root);
    await ensureAppDirectories(paths);
    await mkdir(paths.browserProfile, { recursive: true });
    const database = new StudyDatabase(paths.database);
    database.setMeta("last_successful_canvas_sync", "2026-08-28T10:00:00.000Z");
    database.upsertCourse({ canvasId: "101", code: "ZZZ1001", name: "Algorithms", state: "current", canvasUrl: "https://canvas.example.edu/courses/101" });
    browser.withCanvasPage.mockRejectedValueOnce(new CanvasAuthenticationError());
    const service = new StudyService(database, { ...DEFAULT_CONFIG, crawlCourseWebsites: false }, paths);
    const summary = await service.sync({ crawlWebsites: false });
    expect(summary.warnings[0]?.message).toContain("study_begin_login");
    expect(database.getMeta("canvas_auth_state")).toBe("expired_or_not_authenticated");
    expect(database.getMeta("canvas_auth_checked_at")).toBeTruthy();
    expect(database.getMeta("last_successful_canvas_sync")).toBe("2026-08-28T10:00:00.000Z");
    expect(database.findCourse("ZZZ1001")?.name).toBe("Algorithms");
    database.close();
    await rm(root, { recursive: true, force: true });
  });

  it("records successful reauthentication separately from a content refresh", async () => {
    const database = new StudyDatabase(":memory:");
    database.setMeta("last_successful_canvas_sync", "2026-08-28T10:00:00.000Z");
    browser.interactiveLogin.mockResolvedValueOnce(undefined);
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/reauth"));
    await service.login();
    expect(database.getMeta("canvas_last_authenticated_at")).toBeTruthy();
    expect(database.getMeta("last_successful_canvas_sync")).toBe("2026-08-28T10:00:00.000Z");
    database.close();
  });

  it("does not record a successful refresh if authentication expires in a course component", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-partial-auth-"));
    const paths = appPaths(root);
    await ensureAppDirectories(paths);
    await mkdir(paths.browserProfile, { recursive: true });
    const database = new StudyDatabase(paths.database);
    database.setMeta("last_successful_canvas_sync", "2026-08-28T10:00:00.000Z");
    const course = database.upsertCourse({ canvasId: "101", code: "ZZZ1001", name: "Algorithms", state: "current", canvasUrl: "https://canvas.example.edu/courses/101" });
    vi.spyOn(CanvasSyncEngine.prototype, "discoverCourses").mockResolvedValue([course]);
    vi.spyOn(CanvasSyncEngine.prototype, "syncCourse").mockResolvedValue({ summary: { course: course.code, canvas: {}, websites: {}, changes: { added: 0, updated: 0, removed: 0 }, warnings: [{ course: course.code, source: "Canvas", message: "files: Canvas session is not authenticated or has expired" }] } } as Awaited<ReturnType<CanvasSyncEngine["syncCourse"]>>);
    browser.withCanvasPage.mockImplementationOnce(async (_paths, _url, _logger, callback) => callback({}, {}));
    const service = new StudyService(database, { ...DEFAULT_CONFIG, crawlCourseWebsites: false }, paths);
    await service.sync();
    expect(database.getMeta("canvas_auth_state")).toBe("expired_or_not_authenticated");
    expect(database.getMeta("last_successful_canvas_sync")).toBe("2026-08-28T10:00:00.000Z");
    database.close();
    await rm(root, { recursive: true, force: true });
  });
});
