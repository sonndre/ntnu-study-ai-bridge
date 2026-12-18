import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import type { ExtractedLink, ExtractedPage } from "../types.js";
import { canonicalizeUrl, isFileUrl } from "../web/url.js";

export const HTML_EXTRACTION_VERSION = 3;

const CONTENT_SELECTORS = [
  "#dokuwiki__content .page",
  "#dokuwiki__content",
  "main",
  "article",
  "[role=main]",
  "#content",
  ".content"
];

function formulaFromElement(element: Element): { formula: string; display: boolean } | null {
  const tag = element.tagName.toLowerCase();
  if (tag === "script" && /math\/tex/i.test(element.getAttribute("type") ?? "")) {
    return { formula: element.textContent?.trim() ?? "", display: /mode=display/i.test(element.getAttribute("type") ?? "") };
  }
  if (tag === "annotation" && /(?:x-tex|latex)/i.test(element.getAttribute("encoding") ?? "")) {
    return { formula: element.textContent?.trim() ?? "", display: Boolean(element.closest("math[display=block], .katex-display")) };
  }
  if (tag === "img" && /(?:math|latex|formula)/i.test(`${element.className} ${element.getAttribute("src") ?? ""}`)) {
    const formula = element.getAttribute("alt") ?? element.getAttribute("title") ?? "";
    return formula ? { formula, display: element.classList.contains("display") } : null;
  }
  const formula = element.getAttribute("data-tex") ?? element.getAttribute("data-latex") ?? element.getAttribute("data-formula");
  if (formula) return { formula, display: element.classList.contains("katex-display") || element.getAttribute("display") === "block" };
  return null;
}

function preserveMath(document: Document): void {
  const selectors = [
    "script[type^='math/tex']",
    "annotation[encoding='application/x-tex']",
    "annotation[encoding='application/latex']",
    "[data-tex]",
    "[data-latex]",
    "[data-formula]",
    "img.math",
    "img.latex"
  ];
  const candidates = [...document.querySelectorAll(selectors.join(","))];
  for (const element of candidates) {
    if (!element.isConnected || element.closest("[data-ntnu-math]")) continue;
    const value = formulaFromElement(element);
    if (!value?.formula) continue;
    const placeholder = document.createElement("span");
    placeholder.setAttribute("data-ntnu-math", value.formula);
    placeholder.setAttribute("data-display", value.display ? "true" : "false");
    placeholder.textContent = value.formula;
    const replaceTarget = element.tagName.toLowerCase() === "annotation" ? element.closest("math, .katex") ?? element : element;
    replaceTarget.replaceWith(placeholder);
  }
}

function removeNonContent(document: Document): void {
  for (const element of document.querySelectorAll("script,style,noscript,template")) element.remove();
  for (const element of document.querySelectorAll(".portlet-title-text")) {
    if (/\bportlet\b/i.test(element.textContent ?? "")) element.remove();
  }
}

function absolutize(content: Element, baseUrl: string): void {
  for (const element of content.querySelectorAll<HTMLElement>("a[href], img[src]")) {
    const attribute = element.tagName.toLowerCase() === "a" ? "href" : "src";
    const value = element.getAttribute(attribute);
    if (!value) continue;
    try {
      element.setAttribute(attribute, new URL(value, baseUrl).href);
    } catch {
      // Keep malformed links as text; they will not enter the crawl queue.
    }
  }
}

function contentElement(document: Document, url: string): { element: Element; title?: string } {
  for (const selector of CONTENT_SELECTORS) {
    const element = document.querySelector(selector);
    if (element && (element.textContent?.trim().length ?? 0) > 20) return { element };
  }
  const parsed = new Readability(document, { charThreshold: 40 }).parse();
  if (parsed?.content) {
    const wrapper = document.createElement("main");
    wrapper.innerHTML = parsed.content;
    return { element: wrapper, title: parsed.title ?? undefined };
  }
  return { element: document.body ?? document.documentElement, title: new URL(url).pathname };
}

function parseTables(content: Element): Array<{ headers: string[]; rows: string[][] }> {
  return [...content.querySelectorAll("table")].map((table) => {
    const rows = [...table.querySelectorAll("tr")].map((row) =>
      [...row.querySelectorAll(":scope > th, :scope > td")].map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
    );
    const headerRow = table.querySelector<HTMLTableRowElement>("thead tr") ?? table.querySelector<HTMLTableRowElement>("tr");
    const headers = headerRow
      ? [...headerRow.querySelectorAll(":scope > th, :scope > td")].map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
      : [];
    const headerIndex = headerRow ? [...table.querySelectorAll<HTMLTableRowElement>("tr")].indexOf(headerRow) : -1;
    return { headers, rows: rows.filter((_row, index) => index !== headerIndex) };
  });
}

function markdownFor(content: Element): string {
  const turndown = new TurndownService({
    headingStyle: "atx",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
    strongDelimiter: "**"
  });
  turndown.use(gfm);
  turndown.addRule("preserved-math", {
    filter: (node) => node.nodeType === 1 && (node as Element).hasAttribute("data-ntnu-math"),
    replacement: (_content, node) => {
      const element = node as HTMLElement;
      const formula = element.getAttribute("data-ntnu-math")?.trim() ?? "";
      return element.getAttribute("data-display") === "true" ? `\n\n$$\n${formula}\n$$\n\n` : `$${formula}$`;
    }
  });
  turndown.addRule("remove-form-controls", {
    filter: ["form", "button", "input", "select", "textarea", "script", "style", "noscript", "template"],
    replacement: () => ""
  });
  return turndown
    .turndown(content.innerHTML)
    .replace(/\n{4,}/g, "\n\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function cleanTitle(value: string, url: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  const pipe = compact.indexOf(" | ");
  const withoutPipe = pipe > 2 ? compact.slice(0, pipe) : compact;
  const hostname = new URL(url).hostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return withoutPipe
    .replace(new RegExp(`\\s+[-–—]\\s+${hostname}\\s*$`, "i"), "")
    .replace(/\s+er et emne ved NTNU\b.*$/i, "")
    .replace(/\s+is a course at NTNU\b.*$/i, "")
    .trim();
}

function pathTitle(url: string): string {
  const segment = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "");
  const stem = segment.replace(/\.[a-z0-9]{1,8}$/i, "").replace(/[-_]+/g, " ").trim();
  return stem ? `${stem[0]!.toLocaleUpperCase("nb-NO")}${stem.slice(1)}` : new URL(url).hostname;
}

function pageTitle(document: Document, selected: { element: Element; title?: string }, url: string): string {
  const htmlTitle = cleanTitle(document.title, url);
  const socialTitle = cleanTitle(document.querySelector<HTMLMetaElement>('meta[property="og:title"],meta[name="twitter:title"]')?.content ?? "", url);
  const heading = cleanTitle(selected.element.querySelector("h1")?.textContent ?? document.querySelector("h1")?.textContent ?? "", url);
  const fallback = pathTitle(url);
  const rawNamespace = /^(?:[\p{L}\p{N}_-]+:){2,}[\p{L}\p{N}_-]+$/u;
  const scheduleHeading = /^(?:week|uke)\s*\d+\b/i;
  for (const candidate of [socialTitle, heading, htmlTitle, selected.title ? cleanTitle(selected.title, url) : ""]) {
    if (!candidate || rawNamespace.test(candidate) || scheduleHeading.test(candidate) || /^(?:redirecting|videresender)\b/i.test(candidate)) continue;
    return candidate.slice(0, 200);
  }
  return fallback.slice(0, 200);
}

function sourceUpdatedAt(document: Document): string | null {
  const meta = document.querySelector<HTMLMetaElement>([
    'meta[property="article:modified_time"]',
    'meta[property="og:updated_time"]',
    'meta[name="last-modified"]',
    'meta[name="date.modified"]',
    'meta[itemprop="dateModified"]'
  ].join(","))?.content?.trim();
  const time = document.querySelector<HTMLTimeElement>("time.updated[datetime],time.modified[datetime],[itemprop=dateModified][datetime]")?.dateTime?.trim();
  const pageInfo = document.querySelector(".pageinfo,.docInfo,.docinfo")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  const pageInfoDate = pageInfo.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\b/);
  const candidate = meta || time || (pageInfoDate
    ? `${pageInfoDate[1]}-${pageInfoDate[2]!.padStart(2, "0")}-${pageInfoDate[3]!.padStart(2, "0")}${pageInfoDate[4] ? `T${pageInfoDate[4].padStart(2, "0")}:${pageInfoDate[5]}:${pageInfoDate[6] ?? "00"}` : ""}`
    : "");
  if (!candidate) return null;
  const timestamp = Date.parse(candidate);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : candidate.slice(0, 200);
}

export function looksLikeAuthenticationHtml(html: string, finalUrl = ""): boolean {
  const sample = html.slice(0, 30_000).toLowerCase();
  const url = finalUrl.toLowerCase();
  const hasLoginForm = /<form[^>]+(?:login|signin|authentication)/i.test(sample) || /type=["']password["']/i.test(sample);
  const hasFeide = sample.includes("feide") && (sample.includes("logg inn") || sample.includes("login") || sample.includes("sign in"));
  const loginUrl = /login|signin|saml|feide|idp/.test(url) && !url.includes("/api/v1/");
  return hasLoginForm || hasFeide || loginUrl;
}

export function rejectedHtmlReason(html: string, finalUrl = ""): string | null {
  if (looksLikeAuthenticationHtml(html, finalUrl)) return "authentication or SSO page";
  const sample = html.slice(0, 50_000);
  if (/mangler informasjonskapsel|missing (?:a )?cookie/i.test(sample)) return "authentication cookie error page";
  const title = sample.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim() ?? "";
  const metaRefresh = /<meta[^>]+http-equiv=["']?refresh\b/i.test(sample);
  if (/^(?:redirecting|videresender)(?:\b|…|\.\.\.)/i.test(title) && (metaRefresh || sample.length < 20_000)) return "transient client-side redirect page";
  return null;
}

export function extractHtml(html: string, url: string): ExtractedPage {
  const dom = new JSDOM(html, { url });
  try {
    const document = dom.window.document;
    preserveMath(document);
    removeNonContent(document);
    const canonicalHref = document.querySelector<HTMLLinkElement>('link[rel~="canonical"]')?.href;
    const canonicalUrl = canonicalizeUrl(canonicalHref || url, url) ?? url;
    const robotsText = [...document.querySelectorAll<HTMLMetaElement>('meta[name="robots"], meta[name="googlebot"]')]
      .map((meta) => meta.content.toLowerCase())
      .join(",");
    const selected = contentElement(document, url);
    absolutize(selected.element, url);
    // The searchable Markdown stays limited to the academic content element, while
    // discovery inspects the page link graph (including DokuWiki course navigation).
    // Crawl policy still rejects unrelated hosts and paths.
    const linkRoot = document.body ?? selected.element;
    absolutize(linkRoot, url);
    const links: ExtractedLink[] = [];
    for (const anchor of linkRoot.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      const resolved = canonicalizeUrl(anchor.href, url);
      if (!resolved) continue;
      links.push({
        url: anchor.href,
        canonicalUrl: resolved,
        text: (anchor.textContent ?? "").replace(/\s+/g, " ").trim(),
        rel: anchor.getAttribute("rel"),
        isFile: isFileUrl(resolved)
      });
    }
    const headings = [...selected.element.querySelectorAll("h1,h2,h3,h4,h5,h6")]
      .map((heading) => (heading.textContent ?? "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const title = pageTitle(document, selected, canonicalUrl);
    const fallbackHeading = headings.length === 0 && new URL(canonicalUrl).hostname === "wiki.math.ntnu.no";
    return {
      title,
      markdown: `${fallbackHeading ? `# ${title}\n\n` : ""}${markdownFor(selected.element)}`,
      headings: fallbackHeading ? [title] : headings,
      headingSource: fallbackHeading ? "page_title_fallback" : "source",
      links: [...new Map(links.map((link) => [`${link.canonicalUrl}\u0000${link.text}`, link])).values()],
      tables: parseTables(selected.element),
      canonicalUrl,
      sourceUpdatedAt: sourceUpdatedAt(document),
      robots: { noindex: /(?:^|,)\s*noindex/.test(robotsText), nofollow: /(?:^|,)\s*nofollow/.test(robotsText) }
    };
  } finally {
    dom.window.close();
  }
}
