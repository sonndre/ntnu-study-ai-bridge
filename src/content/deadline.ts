import { DateTime } from "luxon";
import type { ExtractedPage } from "../types.js";

export interface ExtractedDeadline {
  key: string;
  title: string;
  dueAt: string;
  dateText: string;
  extractionMethod: "table" | "assessment" | "prose";
  raw: Record<string, unknown>;
}

const DEADLINE_HEADER = /(?:deadline|due(?: date)?|frist|innlevering)/i;
// Bare hyphens commonly denote quantities ("7-8 personer"), not dates.
// Dotted/slashed dates remain valid; hyphenated dates require a year.
const DATE = /(?<![\d.\/-])(\d{1,2})(?:[.\/](\d{1,2})(?:[.\/](20\d{2}|\d{2}))?\.?|-(\d{1,2})-(20\d{2}))(?!\d)/g;
const ISO_DATE = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
const MONTHS: Record<string, number> = {
  januar: 1, jan: 1, februar: 2, feb: 2, mars: 3, april: 4, apr: 4, mai: 5, juni: 6, jun: 6,
  juli: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, oktober: 10, okt: 10,
  november: 11, nov: 11, desember: 12, des: 12
};
const NAMED_DATE = new RegExp(`\\b(\\d{1,2})\\.?\\s+(${Object.keys(MONTHS).sort((a,b) => b.length-a.length).join("|")})(?:\\s+(20\\d{2}))?\\b`, "gi");

function pageYear(page: ExtractedPage, zone: string): number {
  const modified = page.sourceUpdatedAt ? DateTime.fromISO(page.sourceUpdatedAt, { zone }) : null;
  return Number(page.canonicalUrl.match(/(?:\/|\b)(20\d{2})[hv](?:\/|\b)/i)?.[1] ?? (modified?.isValid ? modified.year : DateTime.now().setZone(zone).year));
}

function clean(value: string): string {
  return value.replace(/[*_`]/g, "").replace(/\[([^\]]+)]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim();
}

function parseDeadlineDate(value: string, fallbackYear: number, zone: string): { dueAt: string; dateText: string; dateIndex: number } | null {
  const normalized = clean(value);
  const candidates = [
    ...[...normalized.matchAll(NAMED_DATE)].map(match => ({ match, day: Number(match[1]), month: MONTHS[match[2]!.toLowerCase()]!, year: Number(match[3] ?? fallbackYear) })),
    ...[...normalized.matchAll(DATE)].map(match => ({ match, day: Number(match[1]), month: Number(match[2] ?? match[4]), year: Number(match[3] ?? match[5] ?? fallbackYear) })),
    ...[...normalized.matchAll(ISO_DATE)].map(match => ({ match, day: Number(match[3]), month: Number(match[2]), year: Number(match[1]) }))
  ].sort((a, b) => a.match.index! - b.match.index!);
  const deadlinePosition = normalized.search(DEADLINE_HEADER);
  // Prefer the date attached to "frist", not a later publication/group date.
  const ordered = deadlinePosition >= 0
    ? [...candidates.filter(c => c.match.index! >= deadlinePosition), ...candidates.filter(c => c.match.index! < deadlinePosition).reverse()]
    : candidates;
  for (const { match, day, month, year } of ordered) {
    const tail = normalized.slice(match.index! + match[0].length);
    // Only attach a time immediately following this date, never another sentence.
    const time = tail.match(/^[,\s]*(?:(?:kl\.?|tid(?:\s+(?:for\s+)?innlevering)?|submission time)\s*:?\s*)?([01]?\d|2[0-3])[:.]([0-5]\d)\b/i);
    const parsed = DateTime.fromObject({ year: year < 100 ? year + 2000 : year, month, day, hour: time ? Number(time[1]) : 23, minute: time ? Number(time[2]) : 59 }, { zone });
    if (!parsed.isValid) continue;
    return { dueAt: parsed.toUTC().toISO()!, dateText: `${match[0].trim()}${time ? ` ${time[0].trim()}` : ""}`.trim(), dateIndex: match.index! };
  }
  return null;
}

function tableTitle(headers: string[], row: string[], rowNumber: number): string {
  const numberIndex = headers.findIndex((header) => /^(?:no\.?|nr\.?|number)$/i.test(header.trim()));
  const titleIndex = headers.findIndex((header) => /^(?:title|name|oppgave|øving|oving|exercise(?: sheet)?)$/i.test(header.trim()));
  const topicIndex = headers.findIndex((header) => /^(?:topic|tema|emne)$/i.test(header.trim()));
  const number = numberIndex >= 0 ? clean(row[numberIndex] ?? "") : "";
  const explicitTitle = titleIndex >= 0 ? clean(row[titleIndex] ?? "") : "";
  const topic = topicIndex >= 0 ? clean(row[topicIndex] ?? "") : "";
  if (number && topic) return `Exercise ${number} – ${topic}`;
  if (number) return `Exercise ${number}`;
  if (explicitTitle && topic && explicitTitle !== topic) return `${explicitTitle} – ${topic}`;
  return explicitTitle || topic || `Deadline ${rowNumber + 1}`;
}

function activityTitle(line: string, dateIndex: number, dateText: string, courseCode?: string): string {
  const normalized = clean(line);
  // Work only within the sentence containing the selected deadline. Sentence
  // segmentation understands decimal dates/times; another sentence's activity
  // must not become this deadline's title.
  const sentence = [...new Intl.Segmenter("nb-NO", { granularity: "sentence" }).segment(normalized)]
    .find(segment => segment.index <= dateIndex && segment.index + segment.segment.length > dateIndex);
  const context = sentence?.segment ?? normalized;
  const activity = context.match(/(?<![\p{L}\p{N}])((?:(?:første|andre|tredje|fjerde|femte|neste|siste|first|second|next|last|\d+\.)\s+)?(?:øving(?:en|er)?|oppgave(?:n)?|exercise|assignment|rapport(?:en)?|report|prosjekt(?:et)?|project|gruppeinndeling|påmelding|registrering)(?:\s+(?:nr\.?\s*)?\d+[a-z]?)?)(?![\p{L}\p{N}])/iu);
  if (activity) return activity[1]!.charAt(0).toLocaleUpperCase("nb-NO") + activity[1]!.slice(1);
  const registration = context.match(/(?:melde\s+seg\s+(?:opp|på)|påmelding)\s+(?:til\s+)?(.+?)(?=\s+(?:er|innen|senest|har)\b|[,.;]|$)/iu);
  if (registration && registration[1]!.length <= 100) return `Påmelding ${registration[1]!.trim()}`;
  return `${courseCode ? `${courseCode} — ` : ""}frist ${dateText}`;
}

export function extractDeadlines(page: ExtractedPage, zone = "Europe/Oslo", courseCode?: string): ExtractedDeadline[] {
  const year = pageYear(page, zone);
  const deadlines: ExtractedDeadline[] = [];
  page.tables.forEach((table, tableIndex) => {
    const deadlineIndex = table.headers.findIndex((header) => DEADLINE_HEADER.test(header.trim()));
    if (deadlineIndex < 0) return;
    table.rows.forEach((row, rowIndex) => {
      const value = row[deadlineIndex]?.trim() ?? "";
      const parsed = parseDeadlineDate(value, year, zone);
      if (!parsed) return;
      const { dateIndex: _dateIndex, ...date } = parsed;
      deadlines.push({
        key: `table:${tableIndex}:row:${rowIndex}`,
        title: tableTitle(table.headers, row, rowIndex),
        ...date,
        extractionMethod: "table",
        raw: Object.fromEntries(table.headers.map((header, index) => [header || `column_${index + 1}`, row[index] ?? ""]))
      });
    });
  });

  let heading = "";
  page.markdown.split(/\r?\n/).forEach((line, lineIndex) => {
    const candidate = line.trim();
    const headingMatch = candidate.match(/^#{1,6}\s+(.+)/);
    if (headingMatch) heading = clean(headingMatch[1]!);
    // GFM normally renders tables as pipe rows, but malformed source tables can
    // survive Turndown as one raw HTML line. Never feed those through the prose
    // fallback: the first "available from" date would otherwise become a bogus
    // deadline whose title is the entire table.
    if (!candidate || candidate.length > 800 || candidate.startsWith("|") || /<(?:table|thead|tbody|tfoot|tr|th|td|colgroup|col)\b/i.test(candidate) || !DEADLINE_HEADER.test(candidate)) return;
    const parsed = parseDeadlineDate(line, year, zone);
    if (!parsed) return;
    const { dateIndex, ...date } = parsed;
    // NTNU renders assessment facts as spans rather than a real HTML table.
    // Keep its own assessment heading and the adjacent labeled submission time.
    const assessment = /\bDato\s+(?:for\s+)?Innlevering\b/i.test(candidate);
    const title = assessment && heading ? heading : activityTitle(line, dateIndex, date.dateText, courseCode);
    deadlines.push({ key: `line:${lineIndex}`, title: title.slice(0, 240), ...date, extractionMethod: assessment ? "assessment" : "prose", raw: { line: clean(line), heading } });
  });

  return [...new Map(deadlines.map((deadline) => [`${deadline.key}:${deadline.dueAt}`, deadline])).values()];
}
