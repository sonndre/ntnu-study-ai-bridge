import { describe, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { StudyService } from "../src/service.js";
import { appPaths } from "../src/paths.js";
import { extractFileTextIsolated } from "../src/content/isolated-files.js";

vi.mock("../src/daily.js", async (original) => ({
  ...await original<typeof import("../src/daily.js")>(),
  // Simulate a completely unresponsive Windows scheduler, not a slow network.
  windowsDailyTaskStatus: () => new Promise(() => undefined)
}));

describe("MCP crash resilience", () => {
  it("returns local status without waiting for Task Scheduler or an integrity scan", async () => {
    const database = new StudyDatabase(":memory:");
    const health = vi.spyOn(database, "health");
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/status"));
    const status = await service.status();
    expect(status.mcp).toBe("ready");
    expect(health).toHaveBeenCalledWith(false);
    database.close();
  }, 1_000);

  it("fails an expired run during a status poll without waiting for a new sync", () => {
    const database = new StudyDatabase(":memory:");
    const runId = database.startSync({});
    database.acquireLease("sync", "crashed-process", 1, new Date("2020-01-01"));
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/status"));
    const status = service.syncJobStatus(runId);
    expect(status.status).toBe("failed");
    expect(status.completedAt).toBeTruthy();
    expect(status.error).toContain("Indexed data was retained");
    // A late callback from the abandoned job must not overwrite the failure.
    database.finishSync(runId, "completed", {});
    expect(database.getSyncRun(runId)?.status).toBe("failed");
    database.close();
  });

  it("does not fail a live job belonging to a different Claude copy", () => {
    const database = new StudyDatabase(":memory:");
    const runId = database.startSync({});
    database.acquireLease("sync", "other-copy", 60_000);
    database.syncProgress(runId, "extracting_file", { file: "lecture.pdf" });
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/status"));
    expect(service.syncJobStatus(runId)).toMatchObject({ status: "running", progress: { file: "lecture.pdf" } });
    database.close();
  });

  it("bounds a stuck parser and can extract the next file afterwards", async () => {
    const timedOut = await extractFileTextIsolated("lecture.pdf", new Uint8Array(), "application/pdf", 1);
    expect(timedOut.unreadableReason).toContain("timed out");
    const next = await extractFileTextIsolated("notes.txt", new TextEncoder().encode("Still working"));
    expect(next.text).toContain("Still working");
  });

  it("keeps the event loop responsive during PDF extraction and releases worker heaps", async () => {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 20; i++) pdf.addPage().drawText(`Lecture ${i + 1}`);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    try {
      const result = await extractFileTextIsolated("lecture.pdf", await pdf.save(), "application/pdf");
      expect(result.unreadableReason).toBeNull();
      expect(result.units).toHaveLength(20);
      expect(ticks).toBeGreaterThan(0);
    } finally { clearInterval(timer); }
  });
});
