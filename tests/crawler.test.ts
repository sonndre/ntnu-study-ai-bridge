import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BoundedCrawler, StaticReadOnlyClient, limitedBytes } from "../src/web/crawler.js";
import { canonicalizeUrl, inferCourseScope, isAllowedByPolicy } from "../src/web/url.js";

let server: Server;
let origin: string;
let visited: string[];

beforeEach(async () => {
  visited = [];
  server = createServer((request, response) => {
    const pathname = new URL(request.url!, "http://localhost").pathname;
    visited.push(pathname);
    if (pathname === "/robots.txt") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("User-agent: *\nDisallow: /private\nDisallow: /course/private");
      return;
    }
    if (pathname === "/course/offscope") {
      response.writeHead(302, { location: "/outside/login" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    if (pathname === "/course/start") response.end('<main><h1>Start</h1><p>Course homepage content with enough detail.</p><a href="/course/a">A</a><a href="/course/b">B</a><a href="/unrelated/x">Other</a></main>');
    else if (pathname === "/course/a") response.end('<main><h1>A</h1><p>Page A content with enough academic detail.</p><a href="/course/deep">Deep</a></main>');
    else if (pathname === "/course/expired") response.end('<title>Mangler informasjonskapsel</title><main><h1>Mangler informasjonskapsel</h1><p>Feide login cookie error.</p></main>');
    else if (pathname === "/course/robots") response.end('<main><h1>Demo</h1><a href="/course/private.pdf">File</a><a href="/course/private">Page</a><a href="/course/ignored" rel="nofollow">Ignored</a></main>');
    else if (pathname === "/course/excluded") response.end('<meta name="robots" content="noindex"><main><h1>Excluded</h1></main>');
    else if (pathname === "/course/redirecting") response.end('<title>Redirecting…</title><meta http-equiv="refresh" content="0;url=/course/a"><p>Redirecting…</p>');
    else response.end(`<main><h1>${pathname}</h1><p>Academic page content with enough detail for extraction.</p></main>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterEach(async () => new Promise<void>((resolve) => server.close(() => resolve())));

describe("bounded crawler", () => {
  it("canonicalizes fragments, trackers, query order, and DokuWiki IDs", () => {
    expect(canonicalizeUrl("https://EXAMPLE.com:443/a/?utm_source=x&b=2&a=1#top")).toBe("https://example.com/a?a=1&b=2");
    expect(canonicalizeUrl("https://wiki.math.ntnu.no/doku.php?id=demo0001:2099h:start")).toBe("https://wiki.math.ntnu.no/demo0001/2099h/start");
    expect(canonicalizeUrl("https://idp.feide.no/login?state=one&cookieTime=123&SAMLRequest=secret")).toBe("https://idp.feide.no/login");
  });

  it("restricts Math Wiki crawling to the configured course/year namespace", () => {
    const scope = inferCourseScope("https://wiki.math.ntnu.no/demo0001/2099h/start");
    const policy = { rootUrl: "https://wiki.math.ntnu.no/demo0001/2099h/start", ...scope, maxDepth: 5, maxPages: 500, includePatterns: [], excludePatterns: [] };
    expect(isAllowedByPolicy("https://wiki.math.ntnu.no/demo0001/2099h/week1", policy)).toBe(true);
    expect(isAllowedByPolicy("https://wiki.math.ntnu.no/_media/demo0001/2099h/lecture.pdf", policy)).toBe(true);
    expect(isAllowedByPolicy("https://wiki.math.ntnu.no/demo0002/2099h/start", policy)).toBe(false);
  });

  it("enforces max depth", async () => {
    const crawler = new BoundedCrawler(new StaticReadOnlyClient());
    const result = await crawler.crawl({ rootUrl: `${origin}/course/start`, allowedHosts: ["127.0.0.1"], allowedPathPrefixes: ["/course/"], maxDepth: 0, maxPages: 10, includePatterns: [], excludePatterns: [] });
    expect(result.pages).toBe(1);
  });

  it("enforces max pages", async () => {
    const crawler = new BoundedCrawler(new StaticReadOnlyClient());
    const result = await crawler.crawl({ rootUrl: `${origin}/course/start`, allowedHosts: ["127.0.0.1"], allowedPathPrefixes: ["/course/"], maxDepth: 5, maxPages: 2, includePatterns: [], excludePatterns: [] });
    expect(result.pages).toBe(2);
  });

  it("rejects unrelated paths and domains", () => {
    const policy = { rootUrl: `${origin}/course/start`, allowedHosts: ["127.0.0.1"], allowedPathPrefixes: ["/course/"], maxDepth: 5, maxPages: 10, includePatterns: [], excludePatterns: [] };
    expect(isAllowedByPolicy(`${origin}/unrelated/x`, policy)).toBe(false);
    expect(isAllowedByPolicy("https://example.com/course/a", policy)).toBe(false);
    expect(isAllowedByPolicy(`${origin}/course2`, { ...policy, allowedPathPrefixes: ["/course"] })).toBe(false);
    expect(isAllowedByPolicy(`${origin}/course/%2F..%2Fapi`, policy)).toBe(false);
    expect(isAllowedByPolicy("http://127.0.0.1:2/course/start", policy)).toBe(false);
  });

  it("rejects non-read-only methods in the public website client", async () => {
    await expect(new StaticReadOnlyClient().request(`${origin}/course/start`, { method: "POST" })).rejects.toThrow("Blocked non-read-only");
  });

  it("does not index redirects that leave course scope", async () => {
    const pages: string[] = [];
    const crawler = new BoundedCrawler(new StaticReadOnlyClient());
    const result = await crawler.crawl({ rootUrl: `${origin}/course/offscope`, allowedHosts: ["127.0.0.1"], allowedPathPrefixes: ["/course/"], maxDepth: 0, maxPages: 10, includePatterns: [], excludePatterns: [] }, { onPage: (page) => { pages.push(page.canonicalUrl); } });
    expect(result.pages).toBe(0);
    expect(result.skipped).toBe(1);
    expect(pages).toEqual([]);
    expect(visited).toEqual(["/robots.txt", "/course/offscope"]);
  });

  it("respects robots.txt and nofollow before fetching pages or files", async () => {
    const crawler = new BoundedCrawler(new StaticReadOnlyClient());
    const result = await crawler.crawl({ rootUrl: `${origin}/course/robots`, allowedHosts: ["127.0.0.1"], allowedPathPrefixes: ["/course/"], maxDepth: 2, maxPages: 10, includePatterns: [], excludePatterns: [] });
    expect(result.files).toBe(0);
    expect(visited).toEqual(["/robots.txt", "/course/robots"]);
  });

  it("stops oversized responses even without a content-length header", async () => {
    const response = new Response("12345678");
    expect(response.headers.has("content-length")).toBe(false);
    await expect(limitedBytes(response, 7)).rejects.toThrow(/size limit/);
  });

  it.each(["expired", "redirecting", "excluded"])("ignores %s HTML instead of replacing indexed content", async (name) => {
    const pages: string[] = [];
    const crawler = new BoundedCrawler(new StaticReadOnlyClient());
    const result = await crawler.crawl({ rootUrl: `${origin}/course/${name}`, allowedHosts: ["127.0.0.1"], allowedPathPrefixes: ["/course/"], maxDepth: 0, maxPages: 10, includePatterns: [], excludePatterns: [] }, { onPage: (page) => { pages.push(page.canonicalUrl); } });
    expect(result.pages).toBe(0);
    expect(result.skipped).toBe(1);
    expect(pages).toEqual([]);
  });
});
