import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { DateTime } from "luxon";
import type { StudyDatabase } from "./database.js";
import type { AppPaths } from "./paths.js";

type Row = Record<string, unknown>;

function escapeIcs(value: unknown): string {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,");
}

function utcStamp(value: string): string {
  const parsed = DateTime.fromISO(value, { setZone: true }).toUTC();
  if (!parsed.isValid) throw new Error(`Invalid calendar timestamp: ${value}`);
  return parsed.toFormat("yyyyLLdd'T'HHmmss'Z'");
}

function selectDeadlines(database: StudyDatabase, courses: string[]): Row[] {
  const args: number[] = [];
  const clauses = ["d.due_at IS NOT NULL"];
  if (courses.length > 0) {
    clauses.push(`c.id IN (${courses.map(() => "?").join(",")})`);
    args.push(...database.courseIds(courses));
  }
  return database.raw.prepare(`
    SELECT d.id,c.code,d.title,d.due_at,d.date_text,d.source_type,d.confidence,d.url
    FROM visible_deadlines d JOIN courses c ON c.id=d.course_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY d.due_at,c.code,d.title
  `).all(...args) as Row[];
}

export function generateDeadlineCalendar(database: StudyDatabase, courses: string[] = []): { content: string; events: number } {
  const rows = selectDeadlines(database, courses);
  const generated = utcStamp(new Date().toISOString());
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//NTNU Study AI Bridge//Deadlines//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:NTNU deadlines"
  ];
  for (const row of rows) {
    const start = DateTime.fromISO(String(row.due_at), { setZone: true }).toUTC();
    lines.push(
      "BEGIN:VEVENT",
      `UID:${escapeIcs(row.id)}@ntnu-study-ai.local`,
      `DTSTAMP:${generated}`,
      `DTSTART:${start.toFormat("yyyyLLdd'T'HHmmss'Z'")}`,
      `DTEND:${start.plus({ minutes: 1 }).toFormat("yyyyLLdd'T'HHmmss'Z'")}`,
      `SUMMARY:${escapeIcs(`${row.code}: ${row.title}`)}`,
      `DESCRIPTION:${escapeIcs(`Source: ${row.source_type}; confidence: ${row.confidence}; original date: ${row.date_text ?? row.due_at}`)}`,
      ...(row.url ? [`URL:${String(row.url)}`] : []),
      "END:VEVENT"
    );
  }
  lines.push("END:VCALENDAR", "");
  return { content: lines.join("\r\n"), events: rows.length };
}

export async function exportDeadlineCalendar(
  database: StudyDatabase,
  paths: AppPaths,
  options: { courses?: string[]; output?: string } = {}
): Promise<{ file: string; events: number }> {
  const calendar = generateDeadlineCalendar(database, options.courses ?? []);
  const file = path.resolve(options.output ?? path.join(paths.exports, "ntnu-deadlines.ics"));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, calendar.content, "utf8");
  return { file, events: calendar.events };
}
