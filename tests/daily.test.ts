import { describe, expect, it } from "vitest";
import { renderDailyChangeReport } from "../src/daily.js";

describe("daily change reports", () => {
  it("renders detected changes and synchronization warnings", () => {
    const report = renderDailyChangeReport({
      startedAt: "2026-08-20T05:00:00Z",
      completedAt: "2026-08-20T05:01:00Z",
      courses: [],
      warnings: [{ course: "ZZZ1001", source: "Canvas", message: "One file was unavailable" }]
    }, [{ detectedAt: "2026-08-20T05:00:30Z", courseCode: "ZZZ1001", changeType: "deadline_changed", title: "Exercise 1" }]);
    expect(report).toContain("Changes (1)");
    expect(report).toContain("deadline_changed — Exercise 1");
    expect(report).toContain("Warnings (1)");
  });
});
