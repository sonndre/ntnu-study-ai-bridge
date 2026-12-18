import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { appPaths, ensureAppDirectories } from "../src/paths.js";
import { StudyService } from "../src/service.js";

describe("first-Claude-launch monitoring", () => {
  it("starts exactly one refresh across simultaneous service copies", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-monitor-"));
    const paths = appPaths(root);
    await ensureAppDirectories(paths);
    const firstDatabase = new StudyDatabase(paths.database);
    const secondDatabase = new StudyDatabase(paths.database);
    const config = { ...DEFAULT_CONFIG, syncOnFirstClaudeLaunchEachDay: true, crawlCourseWebsites: false, downloadFiles: false };
    const first = new StudyService(firstDatabase, config, paths);
    const second = new StudyService(secondDatabase, config, paths);
    const results = [first.startDailyLaunchSync(), second.startDailyLaunchSync()];
    expect(results.filter((result) => result.started)).toHaveLength(1);

    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        await access(paths.dailyReport);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    expect(Number((firstDatabase.raw.prepare("SELECT COUNT(*) AS count FROM sync_runs").get() as Record<string, unknown>).count)).toBe(1);
    firstDatabase.close();
    secondDatabase.close();
    await rm(root, { recursive: true, force: true });
  });

  it("skips reopening after a successful refresh on the same Oslo date", () => {
    const database = new StudyDatabase(":memory:");
    const today = DateTime.now().setZone(DEFAULT_CONFIG.timezone).toFormat("yyyy-LL-dd");
    database.setMeta("last_daily_sync_success_date", today);
    const service = new StudyService(database, { ...DEFAULT_CONFIG, syncOnFirstClaudeLaunchEachDay: true }, appPaths("test-data/same-day"));
    expect(service.startDailyLaunchSync()).toEqual(expect.objectContaining({ started: false, reason: "already_completed_today" }));
    database.close();
  });
});
