import type { CourseRecord } from "./types.js";

function normalize(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("nb-NO");
}

export function selector(course: CourseRecord): string {
  return course.canvasId ? "canvas:" + course.canvasId : "local:" + course.id;
}

function matchesName(course: CourseRecord, input: string): boolean {
  const name = normalize(course.name);
  const code = normalize(course.code);
  if (code === input || name === input) return true;
  // Canvas often prepends the course code to the actual title.
  if (!name.startsWith(code)) return false;
  const rest = name.slice(code.length);
  return /^[\s:–—-]/u.test(rest) && rest.replace(/^[\s:–—-]+/u, "") === input;
}

export function resolveCourse(courses: CourseRecord[], identifier: string | number): CourseRecord | null {
  const input = normalize(String(identifier));
  if (!input) return null;
  const split = input.lastIndexOf(" @ ");
  const key = split < 0 ? input : input.slice(0, split);
  const term = split < 0 ? null : input.slice(split + 3);
  const candidates = courses.filter(c => term === null || (c.term && normalize(c.term) === term));
  if (/^(?:canvas|local):\d+$/.test(key)) return candidates.find(c => selector(c) === key) ?? null;
  if (/^\d+$/.test(key)) return candidates.find(c => c.canvasId === key) ?? null;
  if (key.includes("://")) {
    // Only the stored course root is a selector. Never fetch a supplied URL.
    return candidates.find(c => c.canvasUrl && normalize(c.canvasUrl) === key.replace(/\/$/, "")) ?? null;
  }
  const matches = candidates.filter(c => matchesName(c, key));
  if (matches.length > 1) {
    const choices = matches.map(c => [c.code, c.name, c.term ?? "no term", c.state, selector(c)].join(" · "));
    throw new Error("Ambiguous course. Choose an ID or use CODE @ TERM. " + choices.join(" | "));
  }
  return matches[0] ?? null;
}
