import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { discoverCourseLinks, isTrustedSource, lookupCourseSources, sourceFromManualConfig, validateManualSource } from "../src/sources.js";

const wiki = "https://wiki.math.ntnu.no/demo0001/2099h/topics";
const catalogueUrl = "https://www.ntnu.no/studier/emner/DEMO0001";
const classSite = "https://synthetic.idi.ntnu.no/";
let database: StudyDatabase;
beforeEach(() => { database = new StudyDatabase(":memory:"); });
afterEach(() => {
  vi.unstubAllGlobals();
  database.close();
});

function mockCatalogue(html: string, status = 200, robots = "User-agent: *\nAllow: /") {
  const requests = vi.fn(async (url: string, options: RequestInit) => {
    if (url === "https://www.ntnu.no/robots.txt") return new Response(robots);
    if (url !== catalogueUrl || options.method !== "GET" || options.redirect !== "manual") throw new Error("Unexpected request");
    return new Response(html, { status, headers: { "content-type": "text/html" } });
  });
  vi.stubGlobal("fetch", requests);
  return requests;
}

describe("public catalogue validation", () => {
  it("requires opt-in, checks the exact code and does not attach even a verified page", async () => {
    const course = database.ensureCourse("DEMO0001", "Synthetic");
    const requests = mockCatalogue('<title>Emne - Synthetic - DEMO0001 - NTNU</title><main><h1>Synthetic</h1><a href="' + classSite + '">Faglærers emneside</a></main>');
    const preview = await lookupCourseSources(database, course, DEFAULT_CONFIG);
    expect(preview.catalogue.status).toBe("not_checked");
    expect(requests).not.toHaveBeenCalled();
    const result = await lookupCourseSources(database, course, DEFAULT_CONFIG, true);
    expect(requests).toHaveBeenCalledTimes(2);
    expect(result.catalogue).toMatchObject({ status: "verified", rootUrl: catalogueUrl });
    expect(result.suggestions).toMatchObject([{ url: classSite, fromCatalogueUrl: catalogueUrl }]);
    expect(result.confirmationRequired).toBe(true);
    expect(database.listSources(course.id)).toHaveLength(0);
  });

  it.each([
    "<title>DEMO00012</title><h1>DEMO0002</h1><p>See also DEMO0001</p>",
    "<title>DEMO0001</title><h1>Det finnes ingen informasjon for dette studieåret</h1>",
    "<title>DEMO0001 and DEMO0002</title><main>Combined page</main>",
    "<title>DEMO0001</title><h1>DEMO0002</h1>",
    "<title>Om emnet</title><h1>Generic page</h1>",
    '<title>DEMO0001</title><link rel="canonical" href="https://www.ntnu.no/studier/emner/DEMO0002"><main>Another page</main>',
    '<title>DEMO0001</title><form><input type="password"></form>'
  ])("does not advertise an unverified URL (%#)", async html => {
    const course = database.ensureCourse("DEMO0001", "Synthetic");
    mockCatalogue(html);
    const result = await lookupCourseSources(database, course, DEFAULT_CONFIG, true);
    expect(result.catalogue.status).toBe("unverified");
    expect(result.catalogue).not.toHaveProperty("rootUrl");
  });

  it("never probes arbitrary names, blocked hosts, or disallowed catalogue pages", async () => {
    const requests = mockCatalogue("", 200, "User-agent: *\nDisallow: /studier");
    await lookupCourseSources(database, database.ensureCourse("MISSING", "Synthetic"), DEFAULT_CONFIG, true);
    const course = database.ensureCourse("DEMO0001", "Synthetic");
    await lookupCourseSources(database, course, { ...DEFAULT_CONFIG, websiteAllowlist: [] }, true);
    expect(requests).not.toHaveBeenCalled();
    const result = await lookupCourseSources(database, course, DEFAULT_CONFIG, true);
    expect(requests).toHaveBeenCalledTimes(1);
    expect(result.catalogue).not.toHaveProperty("rootUrl");
  });

  it("treats network failure as uncertain and leaves the course intact", async () => {
    const course = database.ensureCourse("DEMO0001", "Synthetic");
    mockCatalogue("", 503);
    const result = await lookupCourseSources(database, course, DEFAULT_CONFIG, true);
    expect(result.catalogue.status).toBe("unavailable");
    expect(database.getCourse(course.id)).toEqual(course);
  });
});

describe("course link evidence", () => {
  it("preserves original Canvas links and their document, including competing terms, until confirmed", async () => {
    const course = database.ensureCourse("DEMO0001", "Synthetic");
    const url = "https://canvas.example.invalid/courses/1";
    const origin = database.upsertSource({ courseId: course.id, type: "canvas", authority: "authoritative", title: "Canvas", rootUrl: url, canonicalUrl: url });
    const document = database.upsertDocument({ courseId: course.id, sourceId: origin.id, externalId: "page", kind: "canvas_page", authority: "authoritative", title: "Synthetic links", content: "Demo" }, []);
    const previous = wiki.replace("2099h", "2098h");
    const links = [wiki, wiki, previous, classSite, "https://www.ntnu.no/ansatte/example"].map(url => ({ url, canonicalUrl: url, text: "Link", rel: null, isFile: false }));
    expect(discoverCourseLinks(database, DEFAULT_CONFIG, course, document.record.id, links)).toEqual([]);
    expect(database.listSources(course.id)).toEqual([origin]);
    const preview = await lookupCourseSources(database, course, DEFAULT_CONFIG);
    expect(preview.suggestions.map(item => item.url).sort()).toEqual([wiki, previous, classSite].sort());
    expect(preview.suggestions.every(item => item.fromDocumentId === document.record.id)).toBe(true);
    const confirmed = sourceFromManualConfig(database, course, { root: wiki, type: "ntnu_wiki", maxDepth: 2, maxPages: 10, includePatterns: [], excludePatterns: [] }, DEFAULT_CONFIG);
    expect(confirmed).toMatchObject({ manual: true, authority: "informational", rootUrl: wiki, allowedPathPrefixes: ["/demo0001/2099h/", "/_media/demo0001/2099h/"] });
    expect(isTrustedSource(confirmed, DEFAULT_CONFIG)).toBe(true);
    expect(isTrustedSource({ ...confirmed, manual: false }, DEFAULT_CONFIG)).toBe(false);
    expect(isTrustedSource(confirmed, { ...DEFAULT_CONFIG, websiteAllowlist: [] })).toBe(false);
    expect((await lookupCourseSources(database, course, DEFAULT_CONFIG)).suggestions.map(item => item.url)).not.toContain(wiki);
  });

  it.each([
    "http://www.ntnu.no/studier/emner/DEMO0001", "https://www.ntnu.no:8080/course", "https://www.ntnu.no.host.invalid/course",
    "https://canvas.ntnu.no/", "https://www.ntnu.no/login", "https://www.ntnu.no/", "https://wiki.math.ntnu.no/",
    "https://user@www.ntnu.no/course", "https://www.ntnu.no/course?token=abc", "https://www.ntnu.no/course?delete=true",
    "https://www.ntnu.no/course.pdf", "https://127.0.0.1/secret", "file:///tmp/example"
  ])("rejects an unsafe manual root (%#)", url => {
    expect(() => validateManualSource(url, DEFAULT_CONFIG)).toThrow();
  });
});
