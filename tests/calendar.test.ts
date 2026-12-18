import { describe, expect, it } from "vitest";
import { StudyDatabase } from "../src/database.js";
import { generateDeadlineCalendar } from "../src/calendar.js";

describe("ICS deadline export", () => {
  it("exports selected structured deadlines with stable identifiers", () => {
    const database = new StudyDatabase(":memory:");
    const course = database.ensureCourse("ZXX1003", "Demo course");
    database.raw.prepare("INSERT INTO deadlines(id,course_id,title,due_at,date_text,source_type,confidence,url,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run("deadline-1", course.id, "Exercise 1, SVD", "2026-09-04T21:59:00.000Z", "04.09.", "course_webpage", "informational", "https://wiki.math.ntnu.no/zxx1003/2026h/exercises", new Date().toISOString());
    const calendar = generateDeadlineCalendar(database, ["ZXX1003"]);
    expect(calendar.events).toBe(1);
    expect(calendar.content).toContain("UID:deadline-1@ntnu-study-ai.local");
    expect(calendar.content).toContain("DTSTART:20260904T215900Z");
    expect(calendar.content).toContain("SUMMARY:ZXX1003: Exercise 1\\, SVD");
    database.close();
  });
});
