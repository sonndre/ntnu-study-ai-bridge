import path from "node:path";
import type { CrawlPolicy } from "../types.js";

const FILE_EXTENSIONS = new Set([
  ".pdf", ".ppt", ".pptx", ".doc", ".docx", ".xls", ".xlsx", ".csv", ".tsv", ".txt", ".md", ".rtf",
  ".zip", ".7z", ".tar", ".gz", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".mp3", ".mp4",
  ".py", ".java", ".c", ".cpp", ".h", ".hpp", ".js", ".ts", ".json", ".xml", ".yaml", ".yml", ".tex", ".ipynb"
]);

const DROP_QUERY_KEYS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid", "ref", "source",
  "do", "rev", "sectok", "purge", "print", "redirect", "from",
  "state", "cookietime", "session_state", "relaystate", "samlrequest", "samlresponse"
]);

export function canonicalizeUrl(input: string, base?: string): string | null {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    return null;
  }
  if (!new Set(["http:", "https:"]).has(url.protocol) || url.username || url.password) return null;
  if ([...url.searchParams.keys()].some(key => /token|password|signature|credential|verifier|api[_-]?key|^session(id)?$|^auth$/i.test(key))) return null;
  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if ((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80")) url.port = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/{2,}/g, "/");

  if (url.hostname === "wiki.math.ntnu.no") {
    const id = url.searchParams.get("id");
    if (/\/doku\.php$/i.test(url.pathname) && id) {
      url.pathname = `/${id.replace(/:+/g, "/")}`;
      url.search = "";
    } else {
      url.pathname = url.pathname.replace(/%3A/gi, "/").replace(/:+/g, "/");
    }
  }

  for (const key of [...url.searchParams.keys()]) {
    if (DROP_QUERY_KEYS.has(key.toLowerCase()) || key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
  return url.href;
}

export function isFileUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return FILE_EXTENSIONS.has(path.extname(url.pathname).toLowerCase());
  } catch {
    return false;
  }
}

export function inferCourseScope(rootUrl: string): { allowedHosts: string[]; allowedPathPrefixes: string[] } {
  const canonical = canonicalizeUrl(rootUrl);
  if (!canonical) throw new Error(`Invalid course source URL: ${rootUrl}`);
  const url = new URL(canonical);
  let prefix: string;
  if (url.hostname === "wiki.math.ntnu.no") {
    const segments = url.pathname.split("/").filter(Boolean);
    prefix = segments.length >= 2 ? `/${segments.slice(0, 2).join("/")}/` : `${url.pathname.replace(/\/+$/, "")}/`;
  } else if (url.pathname === "/") {
    prefix = "/";
  } else if (isFileUrl(canonical)) {
    prefix = `${path.posix.dirname(url.pathname).replace(/\/+$/, "")}/`;
  } else {
    const segments = url.pathname.split("/").filter(Boolean);
    const last = segments.at(-1)?.toLowerCase();
    const looksLikePage = Boolean(last && (/^(start|index|home|overview|course|emne|welcome|lecture_plan|exercises)(?:\.[a-z]+)?$/.test(last) || /\.(?:html?|php|aspx?)$/i.test(last)));
    prefix = `/${(looksLikePage ? segments.slice(0, -1) : segments).join("/")}/`.replace(/\/{2,}/g, "/");
  }
  const prefixes = [prefix];
  if (url.hostname === "wiki.math.ntnu.no" && !prefix.startsWith("/_media/")) prefixes.push(`/_media${prefix}`.replace(/\/{2,}/g, "/"));
  return { allowedHosts: [url.hostname], allowedPathPrefixes: prefixes };
}

export function hostMatches(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase();
  const expected = pattern.toLowerCase();
  return expected.startsWith("*.") ? host.endsWith(expected.slice(1)) && host !== expected.slice(2) : host === expected;
}

export function isAllowlistedHost(hostname: string, allowlist: string[]): boolean {
  return allowlist.some((pattern) => hostMatches(hostname, pattern));
}

export function isAllowedByPolicy(input: string, policy: CrawlPolicy): boolean {
  const canonical = canonicalizeUrl(input);
  if (!canonical) return false;
  const url = new URL(canonical);
  // Scope every request (including redirects and files) to one origin and
  // complete path segments. /course/1 must never include /course/100.
  if (url.origin !== new URL(policy.rootUrl).origin) return false;
  if (!policy.allowedHosts.some((host) => hostMatches(url.hostname, host))) return false;
  if (!policy.allowedPathPrefixes.some((prefix) => {
    const base = prefix.replace(/\/+$/, "");
    return prefix.startsWith("/") && (url.pathname === base || url.pathname.startsWith(base + "/"));
  })) return false;
  if (/%(?:2f|5c|25|00|3f|23)/i.test(url.pathname)) return false;
  let pathText: string;
  try { pathText = decodeURIComponent(url.pathname); } catch { return false; }
  if (/(?:^|\/)(?:login|logout|signin|admin|search|auth|saml|oauth|api|edit|delete)(?:\/|$)/i.test(pathText)) return false;
  const target = `${url.pathname}${url.search}`;
  if (policy.excludePatterns.some((pattern) => new RegExp(pattern, "i").test(target))) return false;
  if (policy.includePatterns.length && !policy.includePatterns.some((pattern) => new RegExp(pattern, "i").test(target))) return false;
  if ([...url.searchParams.keys()].some((key) => /^(?:do|action|edit|delete|login|logout|rev|search|method|_method|return|next)$/i.test(key))) return false;
  return true;
}
