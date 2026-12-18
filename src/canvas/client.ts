import type { BrowserContext, Page } from "playwright-core";
import type { Logger } from "pino";
import { CanvasAuthenticationError, CanvasError, CanvasNetworkError, CanvasRateLimitError, CanvasReadOnlyViolation } from "./errors.js";

const READ_ONLY_METHODS = new Set(["GET", "HEAD"]);

export function assertCanvasReadOnly(method: string): "GET" | "HEAD" {
  const normalized = method.toUpperCase();
  if (!READ_ONLY_METHODS.has(normalized)) throw new CanvasReadOnlyViolation(normalized);
  return normalized as "GET" | "HEAD";
}

export interface CanvasResponse<T> {
  data: T;
  status: number;
  url: string;
  headers: Record<string, string>;
}

interface BrowserFetchResult {
  status: number;
  statusText: string;
  url: string;
  redirected: boolean;
  headers: Record<string, string>;
  text: string;
}

export function parseLinkHeader(value: string | null | undefined): Record<string, string> {
  if (!value) return {};
  const links: Record<string, string> = {};
  for (const part of value.split(/,(?=\s*<)/)) {
    const match = part.match(/^\s*<([^>]+)>(.*)$/);
    const relation = match?.[2]?.match(/;\s*rel\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;,\s"']+))(?=\s*(?:;|$))/i);
    if (!match || !relation) throw new CanvasError("Canvas returned an invalid pagination header. Retry the refresh.");
    const rels = (relation[1] ?? relation[2] ?? relation[3]!).trim().toLowerCase().split(/\s+/);
    for (const rel of rels) {
      if (rel === "next" && links.next && links.next !== match[1]) throw new CanvasError("Canvas returned conflicting next pages");
      links[rel] = match[1]!;
    }
  }
  return links;
}

export function parseCanvasJson<T>(body: string): T {
  // Session-authenticated responses can have Canvas's anti-hijacking prefix.
  // Strip only that literal prefix and parse as data, never as JavaScript.
  try {
    return JSON.parse(body.replace(/^\s*while\(1\);/, "")) as T;
  } catch {
    throw new CanvasError("Canvas returned invalid JSON. Retry the refresh.");
  }
}

function retryDelay(headers: Record<string, string>, attempt: number): number {
  const seconds = Number(headers["retry-after"]);
  return Number.isFinite(seconds) ? Math.min(seconds * 1_000, 15_000) : 500 * 2 ** attempt;
}

export class CanvasReadOnlyClient {
  private readonly origin: string;

  constructor(
    private readonly context: BrowserContext,
    private readonly page: Page,
    private readonly baseUrl: string,
    private readonly logger?: Logger
  ) {
    const base = new URL(baseUrl);
    if (base.protocol !== "https:" || base.username || base.password) throw new CanvasReadOnlyViolation("insecure Canvas origin");
    this.origin = base.origin;
  }

  private resolve(pathOrUrl: string): string {
    const url = new URL(pathOrUrl, this.baseUrl);
    if (url.origin !== this.origin || url.username || url.password) throw new CanvasReadOnlyViolation("unexpected Canvas origin");
    return url.href;
  }

  async requestJson<T>(pathOrUrl: string, method = "GET"): Promise<CanvasResponse<T>> {
    const safeMethod = assertCanvasReadOnly(method);
    const url = this.resolve(pathOrUrl);
    if (!new URL(url).pathname.startsWith("/api/v1/")) throw new CanvasReadOnlyViolation("unexpected Canvas API path");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let result: BrowserFetchResult;
      try {
        result = await this.page.evaluate(
          async ({ target, requestMethod }) => {
            const response = await fetch(target, {
              method: requestMethod,
              credentials: "same-origin",
              cache: "no-store",
              redirect: "manual",
              signal: AbortSignal.timeout(45_000),
              headers: { accept: "application/json+canvas-string-ids" }
            });
            return {
              status: response.status,
              statusText: response.statusText,
              url: response.url,
              redirected: response.redirected,
              headers: Object.fromEntries(response.headers.entries()),
              text: requestMethod === "HEAD" ? "" : await response.text()
            };
          },
          { target: url, requestMethod: safeMethod }
        );
      } catch {
        throw new CanvasNetworkError();
      }
      const contentType = result.headers["content-type"]?.toLowerCase() ?? "";
      if (result.status === 401 || result.status === 0 || result.redirected || (result.status >= 300 && result.status < 400)) {
        throw new CanvasAuthenticationError(undefined, result.status);
      }
      if (result.status === 429) {
        if (attempt === 3) throw new CanvasRateLimitError(Number(result.headers["retry-after"]) || null, result.url);
        const delay = retryDelay(result.headers, attempt);
        this.logger?.warn({ delay, attempt: attempt + 1 }, "Canvas rate limit; retrying");
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      if (result.status >= 500) {
        if (attempt === 3) throw new CanvasError(`Canvas temporary error ${result.status}`, result.status, result.url);
        await new Promise((resolve) => setTimeout(resolve, retryDelay(result.headers, attempt)));
        continue;
      }
      if (result.status < 200 || result.status >= 300) throw new CanvasError("Canvas returned HTTP " + result.status, result.status);
      if (safeMethod === "HEAD") return { data: undefined as T, status: result.status, url: result.url, headers: result.headers };
      if (!contentType.includes("json") || /^\s*</.test(result.text)) {
        if ((await import("../content/html.js")).looksLikeAuthenticationHtml(result.text, result.url)) throw new CanvasAuthenticationError(undefined, result.status);
        throw new CanvasError("Canvas returned a non-JSON response. Retry the refresh.", result.status);
      }
      return { data: parseCanvasJson<T>(result.text), status: result.status, url: result.url, headers: result.headers };
    }
    throw new CanvasError("Canvas request failed after retries", undefined, url);
  }

  async paginate<T>(pathOrUrl: string, maxPages = 200): Promise<T[]> {
    const items: T[] = [];
    let next: string | undefined = pathOrUrl;
    const seen = new Set<string>();
    let pages = 0;
    while (next && pages < maxPages) {
      const absolute = this.resolve(next);
      if (seen.has(absolute)) throw new CanvasError("Canvas pagination loop detected", undefined, absolute);
      seen.add(absolute);
      const response = await this.requestJson<T[]>(absolute);
      if (!Array.isArray(response.data)) throw new CanvasError("Canvas paginated endpoint did not return an array", response.status, response.url);
      items.push(...response.data);
      const header = Object.entries(response.headers).find(([key]) => key.toLowerCase() === "link");
      const link = parseLinkHeader(header?.[1]);
      next = link.next ? new URL(link.next, absolute).href : undefined;
      if (next && new URL(next).pathname.replace(/\.json$/, "") !== new URL(absolute).pathname.replace(/\.json$/, "")) {
        throw new CanvasError("Canvas pagination changed endpoints. Retry the refresh.");
      }
      pages += 1;
    }
    if (next) throw new CanvasError(`Canvas pagination exceeded ${maxPages} pages`);
    return items;
  }

  async requestBinary(pathOrUrl: string, maxBytes = 524_288_000): Promise<{ data: Uint8Array }> {
    // BrowserContext.request shares the whole browser cookie jar and buffers
    // complete files. Instead stream a bounded GET and opt in to Canvas cookies
    // on the exact Canvas origin only. Never expose signed URLs in errors.
    const initial = this.resolve(pathOrUrl);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.download(initial, maxBytes);
      } catch (error) {
        if (error instanceof CanvasError) throw error;
        if (attempt === 3) throw new CanvasError("Canvas file transfer interrupted after three attempts");
      }
    }
  }

  private async download(initial: string, maxBytes: number): Promise<{ data: Uint8Array }> {
    let target = new URL(initial);
    for (let redirects = 0; redirects <= 10; redirects++) {
      const local = target.origin === this.origin;
      if (target.protocol !== "https:" || target.username || target.password || (!local && !canvasFileHost(target))) {
        throw new CanvasError("Blocked an untrusted Canvas file destination");
      }
      const headers: Record<string, string> = { accept: "*/*" };
      if (local) {
        if (!/^\/(?:api\/v1\/)?(?:courses\/[0-9]+\/)?files\/[0-9]+(?:\/|$)/.test(target.pathname)) {
          if (/^\/login\b/.test(target.pathname)) throw new CanvasAuthenticationError();
          throw new CanvasError("Blocked an unexpected Canvas file path");
        }
        const cookies = await this.context.cookies([target.href]);
        if (cookies.length) headers.cookie = cookies.map(cookie => cookie.name + "=" + cookie.value).join("; ");
      }
      const response = await fetch(target, {
        method: assertCanvasReadOnly("GET"), redirect: "manual", headers, signal: AbortSignal.timeout(60_000)
      });
      try {
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get("location");
          if (!location) throw new CanvasError("Missing Canvas file redirect destination");
          target = new URL(location, target);
          continue;
        }
        if (local && response.status === 401) throw new CanvasAuthenticationError();
        if (response.status === 429) throw new CanvasRateLimitError(Number(response.headers.get("retry-after")) || null);
        if (!response.ok) throw new CanvasError("Canvas file request returned HTTP " + response.status, response.status);
        if (/text\/html/i.test(response.headers.get("content-type") ?? "")) {
          throw new CanvasError("Canvas returned HTML instead of a file. Check login and file permissions.");
        }
        if (Number(response.headers.get("content-length")) > maxBytes) throw new CanvasError("Canvas file exceeds download limit");
        if (!response.body) throw new CanvasError("Canvas returned no file data");
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of response.body) {
          total += chunk.byteLength;
          if (total > maxBytes) throw new CanvasError("Canvas file exceeds download limit");
          chunks.push(chunk);
        }
        return { data: Buffer.concat(chunks, total) };
      } finally {
        await response.body?.cancel().catch(() => undefined);
      }
    }
    throw new CanvasError("Canvas file download exceeded 10 redirects");
  }
}

// https://community.instructure.com/en/instructure/kb/articles/485223-canvas-domain-email-and-server-management
function canvasFileHost(url: URL): boolean {
  return !url.port && (/\.(?:inscloudgate\.net|canvas-user-content\.com|instructure\.com)$/.test(url.hostname)
    || /^instructure-uploads(?:-[a-z0-9]+)?\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname));
}

export function sortCanvasModules<T extends { position?: number; id?: number }>(modules: T[]): T[] {
  return [...modules].sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) || (a.id ?? 0) - (b.id ?? 0));
}

export function sortCanvasModuleItems<T extends { position?: number; indent?: number; id?: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) || (a.indent ?? 0) - (b.indent ?? 0) || (a.id ?? 0) - (b.id ?? 0));
}
