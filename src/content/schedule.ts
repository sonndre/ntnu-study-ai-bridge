import { DateTime } from "luxon";
import type { ExtractedPage } from "../types.js";

const COLUMN_NAMES = {
  week: /^(week|uke)$/i,
  date: /^(date|dato)$/i,
  topic: /^(topic|tema|emne)$/i,
  lecture: /^(lecture|forelesning)$/i,
  exercise: /^(exercise|øving|oving)$/i,
  material: /^(material|pensum|resources?|ressurser)$/i,
  deadline: /^(deadline|frist|innlevering)$/i
};

export interface ScheduleEntry {
  week: string | null;
  dateText: string | null;
  startsAt: string | null;
  topic: string | null;
  lecture: string | null;
  exercise: string | null;
  material: string | null;
  deadlineText: string | null;
  raw: Record<string, string>;
}

function dateFromText(value: string, zone: string): string | null {
  const formats = ["d.L.yyyy", "dd.L.yyyy", "d.L", "dd.L", "yyyy-MM-dd", "d MMMM yyyy", "d MMM yyyy"];
  for (const format of formats) {
    let parsed = DateTime.fromFormat(value.trim(), format, { locale: "nb", zone });
    if (parsed.isValid) {
      if (!format.includes("y")) parsed = parsed.set({ year: DateTime.now().setZone(zone).year });
      return parsed.toUTC().toISO();
    }
  }
  return null;
}

export function extractSchedule(page: ExtractedPage, zone = "Europe/Oslo"): ScheduleEntry[] {
  const entries: ScheduleEntry[] = [];
  const year = Number(page.canonicalUrl.match(/\/(20\d{2})[hv]\//i)?.[1] ?? DateTime.now().setZone(zone).year);
  for (const table of page.tables) {
    const indices = Object.fromEntries(
      Object.entries(COLUMN_NAMES).map(([key, expression]) => [key, table.headers.findIndex((header) => expression.test(header.trim()))])
    ) as Record<keyof typeof COLUMN_NAMES, number>;
    if (indices.week < 0 && indices.date < 0) continue;
    if (indices.topic < 0 && indices.lecture < 0 && indices.material < 0 && indices.exercise < 0) continue;
    for (const row of table.rows) {
      const raw = Object.fromEntries(table.headers.map((header, index) => [header || `column_${index + 1}`, row[index] ?? ""]));
      const get = (key: keyof typeof COLUMN_NAMES): string | null => indices[key] >= 0 ? row[indices[key]]?.trim() || null : null;
      const dateText = get("date");
      const week = get("week");
      const weekNumber = Number(week?.match(/\d{1,2}/)?.[0]);
      const weekStart = Number.isInteger(weekNumber) && weekNumber >= 1 && weekNumber <= 53
        ? DateTime.fromObject({ weekYear: year, weekNumber, weekday: 1 }, { zone }).toUTC().toISO()
        : null;
      entries.push({
        week, dateText, startsAt: dateText ? dateFromText(dateText, zone) : weekStart,
        topic: get("topic"), lecture: get("lecture"), exercise: get("exercise"), material: get("material"),
        deadlineText: get("deadline"), raw
      });
    }
  }
  const headings = [...page.markdown.matchAll(/^#{1,6}\s+(?:Week|Uke)\s+(\d+)\s*:?\s*(.*)$/gim)];
  headings.forEach((heading, index) => {
    const start = heading.index! + heading[0].length;
    const end = headings[index + 1]?.index ?? page.markdown.length;
    const section = page.markdown.slice(start, end);
    const field = (names: string): string | null => {
      const lines = section.split(/\r?\n/);
      const label = new RegExp(`^\\s*[-*]?\\s*\\*\\*(?:${names}):?\\*\\*\\s*:?\\s*(.*)$`, "i");
      const index = lines.findIndex((line) => label.test(line));
      if (index < 0) return null;
      const first = lines[index]!.match(label)?.[1]?.trim() ?? "";
      const continuation: string[] = [];
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const line = lines[cursor]!;
        if (/^\s*[-*]\s+\*\*[^*]+:?\*\*/.test(line)) break;
        if (line.trim()) continuation.push(line.trim());
      }
      return [first, ...continuation].filter(Boolean).join(" ") || null;
    };
    const lectures = field("Lectures?|Forelesninger?");
    const exercises = field("Exercises?|Øvinger?|Ovinger?");
    const material = field("Materials?|Pensum|Resources?|Ressurser");
    const keywords = field("Keywords?|Nøkkelord|Nokkelord");
    const deadline = field("Deadlines?|Frister?|Innlevering");
    const firstDate = lectures?.match(/\b(\d{1,2})\.(\d{1,2})\./);
    const startsAt = firstDate
      ? DateTime.fromObject({ year, month: Number(firstDate[2]), day: Number(firstDate[1]) }, { zone }).toUTC().toISO()
      : null;
    if (lectures || exercises || material || keywords || deadline) {
      entries.push({
        week: heading[1] ?? null,
        dateText: lectures,
        startsAt,
        topic: heading[2]?.trim() || keywords,
        lecture: lectures,
        exercise: exercises,
        material,
        deadlineText: deadline,
        raw: { heading: heading[0], section: section.trim() }
      });
    }
  });
  return entries;
}
