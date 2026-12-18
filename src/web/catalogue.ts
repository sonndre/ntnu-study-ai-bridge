import { JSDOM } from "jsdom";
import { BoundedCrawler, StaticReadOnlyClient } from "./crawler.js";
import { classifyExternalLink } from "./classify.js";
import { isAllowlistedHost } from "./url.js";

type CatalogueResult =
  | { status: "unverified" | "unavailable" | "unsupported"; message: string }
  | { status: "verified"; rootUrl: string; title: string; linkedPages: string[]; message: string };

// A 200 can be an empty academic year. Body text frequently names *other*
// courses too. Match only a course heading or title at the exact URL.
function catalogueTitle(html: string, code: string): string | null {
  const dom = new JSDOM(html);
  try {
    const { document } = dom.window;
    const headings = [document.title, ...Array.from(document.querySelectorAll("h1"), heading => heading.textContent)];
    if (headings.some(text => /ingen informasjon|no information|ikke funnet|not found/i.test(text))) return null;
    let matched: string | null = null;
    for (const heading of headings) {
      const title = heading.replace(/\s+/g, " ").trim();
      const codes = title.toUpperCase().match(/(?<![\p{L}\p{N}])[A-ZÆØÅ]{2,8}\d{4}(?![\p{L}\p{N}])/gu) ?? [];
      if (codes.some(item => item !== code)) return null;
      if (codes.length === 1) matched ??= title.slice(0, 200);
    }
    return matched;
  } finally {
    dom.window.close();
  }
}

export async function checkCataloguePage(code: string, allowlist: string[]): Promise<CatalogueResult> {
  if (!/^[A-ZÆØÅ]{2,8}\d{4}$/.test(code) || !isAllowlistedHost("www.ntnu.no", allowlist)) {
    return { status: "unsupported", message: "No supported course code or the public catalogue is disabled by the allowlist." };
  }
  const pathname = "/studier/emner/" + encodeURIComponent(code);
  const rootUrl = "https://www.ntnu.no" + pathname;
  const crawler = new BoundedCrawler(new StaticReadOnlyClient(undefined, fetch, 8_000, 1));
  let match: CatalogueResult | undefined;
  try {
    const summary = await crawler.crawl({
      rootUrl, allowedHosts: ["www.ntnu.no"], allowedPathPrefixes: [pathname], includePatterns: ["^" + pathname + "$"],
      maxDepth: 0, maxPages: 1, excludePatterns: []
    }, {
      onPage: result => {
        if (!result.rawHtml || !result.page || result.canonicalUrl !== rootUrl || result.url !== rootUrl) return;
        const title = catalogueTitle(result.rawHtml, code);
        if (!title) return;
        const linkedPages = result.page.robots.nofollow ? [] : result.page.links
          .filter(link => !link.isFile && !/\bnofollow\b/i.test(link.rel ?? "") && /emneside|course (?:home|page|website)|math wiki/i.test(link.text))
          .filter(link => classifyExternalLink(link.canonicalUrl, allowlist).crawlable)
          .map(link => link.canonicalUrl).slice(0, 5);
        match = {
          status: "verified", rootUrl, title, linkedPages,
          message: "The public NTNU heading or title matches this code. The academic year and Canvas enrollment are unverified."
        };
      }
    });
    if (match) return match;
    if (!summary.errors.length) return { status: "unverified", message: "No exact course title or heading found. Check the academic year manually." };
  } catch {
    // The public lookup is optional. Keep locally supported suggestions available.
  }
  return { status: "unavailable", message: "Catalogue unavailable or access restricted. Check the public catalogue manually." };
}
