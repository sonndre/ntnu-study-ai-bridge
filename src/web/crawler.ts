import type { Logger } from "pino";
import robotsParserImport from "robots-parser";
import type { CrawlPageResult, CrawlPolicy, ExtractedLink } from "../types.js";
import { extractHtml, rejectedHtmlReason } from "../content/html.js";
import { canonicalizeUrl, isAllowedByPolicy, isFileUrl } from "./url.js";

const USER_AGENT = "NTNUStudyAI/1.0 (local read-only academic indexer)";
const READ_ONLY_METHODS = new Set(["GET", "HEAD"]);
type RobotPolicy = { isAllowed(url: string, userAgent?: string): boolean | undefined };
const robotsParser = robotsParserImport as unknown as (url: string, text: string) => RobotPolicy;

export class ReadOnlyHttpError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "ReadOnlyHttpError";
  }
}

export class StaticReadOnlyClient {
  constructor(
    private readonly logger?: Logger, private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 30_000, private readonly attempts = 4
  ) {}

  async request(url: string, options: RequestInit = {}): Promise<Response> {
    const method = (options.method ?? "GET").toUpperCase();
    if (!READ_ONLY_METHODS.has(method)) throw new ReadOnlyHttpError(`Blocked non-read-only HTTP method: ${method}`);
    if (options.body != null) throw new ReadOnlyHttpError("Blocked request body on read-only HTTP client");
    for (let attempt = 0; attempt < this.attempts; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, {
          ...options,
          method,
          redirect: "manual",
          credentials: "omit",
          signal: options.signal ?? AbortSignal.timeout(this.timeoutMs),
          headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8", ...options.headers }
        });
        if (response.status === 429 || response.status >= 500) {
          if (attempt + 1 === this.attempts) return response;
          await response.body?.cancel();
          const retryAfter = Number(response.headers.get("retry-after") ?? NaN);
          const delay = Number.isFinite(retryAfter) ? Math.min(retryAfter * 1_000, 15_000) : 500 * 2 ** attempt;
          this.logger?.warn({ status: response.status, attempt: attempt + 1, delay }, "temporary website response; retrying");
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        return response;
      } catch {
        if (attempt + 1 === this.attempts) break;
        await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
      }
    }
    throw new ReadOnlyHttpError("Website request failed or timed out");
  }
}

// Content-Length may be missing, compressed or inaccurate. Stop consuming
// bytes as soon as the decoded response exceeds the permitted size.
export async function limitedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const limitError = new ReadOnlyHttpError("Response exceeds configured download size limit");
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw limitError;
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return Buffer.concat(chunks, size);
    size += chunk.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw limitError;
    }
    chunks.push(chunk.value);
  }
}

export interface CrawlHooks {
  seedUrls?: Array<{ url: string; depth?: number }>;
  conditionalHeaders?: (canonicalUrl: string) => Promise<{ etag?: string | null; lastModified?: string | null }> | { etag?: string | null; lastModified?: string | null };
  onPage?: (result: CrawlPageResult) => Promise<void> | void;
  onFile?: (link: ExtractedLink, foundOnUrl: string) => Promise<void> | void;
  onExternal?: (link: ExtractedLink, foundOnUrl: string) => Promise<void> | void;
}

export interface CrawlSummary {
  pages: number;
  notModified: number;
  files: number;
  externalLinks: number;
  skipped: number;
  errors: Array<{ url: string; error: string }>;
}

export class BoundedCrawler {
  constructor(private readonly http: StaticReadOnlyClient, private readonly logger?: Logger) {}

  private async robotPolicy(root: URL): Promise<RobotPolicy> {
    const robotsUrl = `${root.origin}/robots.txt`;
    const response = await this.http.request(robotsUrl);
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel();
      return robotsParser(robotsUrl, "");
    }
    if (!response.ok || response.headers.get("content-type")?.includes("html")) {
      await response.body?.cancel();
      throw new ReadOnlyHttpError("Unable to verify robots.txt. Website skipped.", response.status);
    }
    return robotsParser(robotsUrl, (await limitedBytes(response, 1_048_576)).toString("utf8"));
  }

  private async requestPage(url: string, headers: Record<string, string>, allowed: (target: string) => boolean) {
    for (let redirects = 0; redirects <= 3; redirects++) {
      const response = await this.http.request(url, { headers });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) return null;
      const target = new URL(location, url);
      target.hash = "";
      const canonical = canonicalizeUrl(target.href);
      if (!canonical || !allowed(target.href) || (target.href !== canonical && target.href !== canonical + "/")) return null;
      url = target.href;
    }
    return null;
  }

  async crawl(policy: CrawlPolicy, hooks: CrawlHooks = {}): Promise<CrawlSummary> {
    const rootCanonical = canonicalizeUrl(policy.rootUrl);
    if (!rootCanonical || !isAllowedByPolicy(rootCanonical, policy)) throw new Error("Invalid or out-of-scope crawl root");
    const root = new URL(rootCanonical);
    const robots = await this.robotPolicy(root);
    const allowed = (target: string) => isAllowedByPolicy(target, policy) && robots.isAllowed(target, USER_AGENT) !== false;
    const queue: Array<{ url: string; depth: number }> = [{ url: rootCanonical, depth: 0 }];
    const queued = new Set([rootCanonical]);
    for (const seed of hooks.seedUrls ?? []) {
      const canonical = canonicalizeUrl(seed.url);
      if (!canonical || queued.has(canonical) || !allowed(canonical) || (seed.depth ?? 1) > policy.maxDepth) continue;
      queued.add(canonical);
      queue.push({ url: canonical, depth: Math.min(Math.max(seed.depth ?? 1, 0), policy.maxDepth) });
    }
    const seen = new Set<string>();
    const processedPages = new Set<string>();
    const summary: CrawlSummary = { pages: 0, notModified: 0, files: 0, externalLinks: 0, skipped: 0, errors: [] };

    while (queue.length && seen.size < policy.maxPages) {
      const item = queue.shift()!;
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      if (!allowed(item.url)) {
        summary.skipped += 1;
        continue;
      }
      try {
        const conditional = await hooks.conditionalHeaders?.(item.url);
        const headers: Record<string, string> = {};
        if (conditional?.etag) headers["if-none-match"] = conditional.etag;
        if (conditional?.lastModified) headers["if-modified-since"] = conditional.lastModified;
        const response = await this.requestPage(item.url, headers, allowed);
        if (!response) {
          summary.skipped += 1;
          summary.errors.push({ url: item.url, error: "Redirect blocked by website policy" });
          continue;
        }
        if (response.status === 304) {
          summary.notModified += 1;
          await hooks.onPage?.({
            url: item.url, canonicalUrl: item.url, depth: item.depth, status: 304,
            etag: response.headers.get("etag"), lastModified: response.headers.get("last-modified"), page: null, notModified: true
          });
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new ReadOnlyHttpError(`HTTP ${response.status}`, response.status);
        }
        const finalCanonical = canonicalizeUrl(response.url || item.url);
        if (!finalCanonical || !allowed(finalCanonical)) {
          await response.body?.cancel();
          summary.skipped += 1;
          this.logger?.debug({ requestedUrl: item.url, finalUrl: response.url }, "website redirect left configured course scope; page ignored");
          continue;
        }
        const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
        if (!contentType.includes("html") && !contentType.includes("xhtml")) {
          await response.body?.cancel();
          summary.skipped += 1;
          continue;
        }
        const html = (await limitedBytes(response, 5_242_880)).toString("utf8");
        const rejected = rejectedHtmlReason(html, finalCanonical);
        if (rejected) {
          summary.skipped += 1;
          this.logger?.debug({ url: finalCanonical, reason: rejected }, "non-content website response ignored");
          continue;
        }
        // Preserve the actual directory slash while resolving relative links.
        const page = extractHtml(html, response.url || finalCanonical);
        const directives = response.headers.get("x-robots-tag") ?? "";
        if (!allowed(page.canonicalUrl) || page.robots.noindex || /\b(noindex|none)\b/i.test(directives)) {
          summary.skipped += 1;
          this.logger?.debug({ url: finalCanonical, canonicalUrl: page.canonicalUrl }, "off-scope canonical page ignored");
          continue;
        }
        if (processedPages.has(page.canonicalUrl)) {
          summary.skipped += 1;
          continue;
        }
        processedPages.add(page.canonicalUrl);
        const pageResult: CrawlPageResult = {
          url: finalCanonical,
          canonicalUrl: page.canonicalUrl,
          depth: item.depth,
          status: response.status,
          etag: response.headers.get("etag"),
          lastModified: response.headers.get("last-modified"),
          page,
          rawHtml: html,
          notModified: false
        };
        summary.pages += 1;
        if (/\bnofollow\b/i.test(directives)) page.robots.nofollow = true;
        await hooks.onPage?.(pageResult);
        if (item.depth >= policy.maxDepth || page.robots.nofollow) continue;
        for (const link of page.links) {
          if (/\bnofollow\b/i.test(link.rel ?? "")) continue;
          if (link.isFile || isFileUrl(link.canonicalUrl)) {
            if (allowed(link.canonicalUrl) && summary.files < policy.maxPages) {
              summary.files += 1;
              await hooks.onFile?.(link, page.canonicalUrl);
            } else {
              summary.externalLinks += 1;
              await hooks.onExternal?.(link, page.canonicalUrl);
            }
          } else if (allowed(link.canonicalUrl)) {
            if (!queued.has(link.canonicalUrl) && queued.size < policy.maxPages * 4) {
              queued.add(link.canonicalUrl);
              queue.push({ url: link.canonicalUrl, depth: item.depth + 1 });
            }
          } else {
            summary.externalLinks += 1;
            await hooks.onExternal?.(link, page.canonicalUrl);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        summary.errors.push({ url: item.url, error: message });
        this.logger?.warn({ url: item.url, error: message }, "website page failed; continuing crawl");
      }
    }
    return summary;
  }
}
