import { createHash } from "node:crypto";
import path from "node:path";
import { DateTime } from "luxon";

export function nowIso(): string {
  return new Date().toISOString();
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function stableId(prefix: string, ...parts: Array<string | number | null | undefined>): string {
  return `${prefix}_${sha256(parts.map((part) => String(part ?? "")).join("\u0000")).slice(0, 24)}`;
}

export function jsonParse<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function sanitizeFilename(input: string, fallback = "file"): string {
  const withoutPath = path.basename(input.replaceAll("\\", "/"));
  const cleaned = withoutPath
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
  const safe = reserved.test(cleaned) ? `_${cleaned}` : cleaned;
  if (!safe) return fallback === "file" ? "file" : sanitizeFilename(fallback);
  if (safe.length <= 180) return safe;
  const extension = path.extname(safe).slice(0, 20);
  return `${safe.slice(0, 160 - extension.length)}-${sha256(safe).slice(0, 10)}${extension}`;
}

export function uniqueFilename(filename: string, used: Set<string>): string {
  const safe = sanitizeFilename(filename);
  const key = safe.toLowerCase();
  if (!used.has(key)) {
    used.add(key);
    return safe;
  }
  const extension = path.extname(safe);
  const base = safe.slice(0, safe.length - extension.length);
  let counter = 2;
  while (used.has(`${base} (${counter})${extension}`.toLowerCase())) counter += 1;
  const result = `${base} (${counter})${extension}`;
  used.add(result.toLowerCase());
  return result;
}

export function osloDateTime(value: string | Date | null | undefined, zone = "Europe/Oslo"): string | null {
  if (!value) return null;
  const parsed = value instanceof Date ? DateTime.fromJSDate(value) : DateTime.fromISO(value, { setZone: true });
  return parsed.isValid ? parsed.setZone(zone).toISO({ suppressMilliseconds: true }) : null;
}

export function toUtcIso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const parsed = value instanceof Date ? DateTime.fromJSDate(value) : DateTime.fromISO(value, { setZone: true });
  return parsed.isValid ? parsed.toUTC().toISO({ suppressMilliseconds: false }) : null;
}

export function parseRelativeDate(value: string, zone = "Europe/Oslo", base = DateTime.now()): string {
  const text = value.trim().toLowerCase();
  const match = text.match(/^(\d+)\s+(minute|hour|day|week|month)s?\s+(ago|from now)$/);
  if (match) {
    const amount = Number(match[1]);
    const unit = match[2] as "minute" | "hour" | "day" | "week" | "month";
    const delta = { [`${unit}s`]: amount };
    return (match[3] === "ago" ? base.setZone(zone).minus(delta) : base.setZone(zone).plus(delta)).toUTC().toISO()!;
  }
  if (text === "today") return base.setZone(zone).startOf("day").toUTC().toISO()!;
  if (text === "tomorrow") return base.setZone(zone).plus({ days: 1 }).startOf("day").toUTC().toISO()!;
  if (text === "monday") return base.setZone(zone).startOf("week").toUTC().toISO()!;
  const parsed = DateTime.fromISO(value, { zone, setZone: true });
  if (!parsed.isValid) throw new Error(`Invalid date: ${value}`);
  return parsed.toUTC().toISO()!;
}

export function safeJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === "string") return redactSensitiveText(item);
    return item;
  });
}

export function redactSensitiveText(value: string): string {
  return value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/^(bearer\s+|canvas_session=|_csrf_token=).*/i, "[REDACTED]")
    .replace(/([?&](?:token|access_token|verifier|api[_-]?key|session|auth|signature|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&\s"'<>\\]+/gi, "$1[REDACTED]");
}

export function truncate(value: string, max = 12_000): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n\n[truncated; ${value.length - max} characters omitted]`;
}
