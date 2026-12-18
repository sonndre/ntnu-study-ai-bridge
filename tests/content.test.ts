import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { extractHtml } from "../src/content/html.js";
import { semanticChunks } from "../src/content/chunk.js";
import { extractSchedule } from "../src/content/schedule.js";
import { extractDeadlines } from "../src/content/deadline.js";
import { osloDateTime, parseRelativeDate, redactSensitiveText, sanitizeFilename, uniqueFilename } from "../src/utils.js";
import { classifyExternalLink } from "../src/web/classify.js";

describe("content normalization", () => {
  it("sanitizes Windows filenames and reserved names", () => {
    expect(sanitizeFilename('CON:<lecture>?*.pdf')).toBe("CON__lecture___.pdf");
    expect(sanitizeFilename("CON")).toBe("_CON");
  });

  it("resolves duplicate filenames deterministically", () => {
    const used = new Set<string>();
    expect(uniqueFilename("notes.pdf", used)).toBe("notes.pdf");
    expect(uniqueFilename("notes.pdf", used)).toBe("notes (2).pdf");
  });

  it("redacts signed download credentials from diagnostics", () => {
    const redacted = redactSensitiveText("GET https://cdn.example/file.pdf?token=secret.jwt&download=1");
    expect(redacted).not.toContain("secret.jwt");
    expect(redacted).toContain("token=[REDACTED]");
  });

  it("normalizes deadlines to Europe/Oslo across daylight saving time", () => {
    expect(osloDateTime("2026-08-20T10:00:00Z")).toContain("12:00:00+02:00");
    expect(osloDateTime("2026-12-20T10:00:00Z")).toContain("11:00:00+01:00");
    expect(DateTime.fromISO(osloDateTime("2026-08-20T10:00:00Z")!, { setZone: true }).offset).toBe(120);
  });

  it("parses future relative deadline ranges", () => {
    const base = DateTime.fromISO("2026-08-20T10:00:00Z");
    expect(parseRelativeDate("14 days from now", "Europe/Oslo", base)).toContain("2026-09-03T10:00:00");
    expect(parseRelativeDate("tomorrow", "Europe/Oslo", base)).toContain("2026-08-20T22:00:00");
  });

  it("converts academic HTML to clean Markdown while removing navigation", () => {
    const page = extractHtml('<html><body><nav>Global menu</nav><main><h1>Algorithms</h1><p>Use <strong>Dijkstra</strong>.</p><table><tr><th>Week</th><th>Topic</th></tr><tr><td>1</td><td>Graphs</td></tr></table></main></body></html>', "https://www.ntnu.no/zzz1001/start");
    expect(page.markdown).toContain("# Algorithms");
    expect(page.markdown).toContain("**Dijkstra**");
    expect(page.markdown).not.toContain("Global menu");
    expect(page.tables[0]?.headers).toEqual(["Week", "Topic"]);
  });

  it("preserves inline and display LaTeX mathematics", () => {
    const page = extractHtml('<html><body><main><p>Solve <script type="math/tex">Ax=b</script>.</p><script type="math/tex; mode=display">\\int_a^b f(x)\\,dx</script></main></body></html>', "https://wiki.math.ntnu.no/zxx1003/2026h/start");
    expect(page.markdown).toContain("$Ax=b$");
    expect(page.markdown).toContain("$$");
    expect(page.markdown).toContain("\\int_a^b");
  });

  it("uses the DokuWiki content region and ignores its sidebar", () => {
    const page = extractHtml('<html><head><title>ZXX1003</title></head><body><aside>Other courses ZXX1004</aside><div id="dokuwiki__content"><div class="page"><h1>Fourier Analysis</h1><p>Official weekly plan.</p></div></div></body></html>', "https://wiki.math.ntnu.no/zxx1003/2026h/start");
    expect(page.markdown).toContain("Fourier Analysis");
    expect(page.markdown).not.toContain("ZXX1004");
  });

  it("uses stable page titles and upstream modification metadata", () => {
    const schedule = extractHtml('<html><head><title>zxx1003:2026h:lecture_plan</title><meta property="article:modified_time" content="2026-08-26T09:30:00+02:00"></head><body><main><h2>Week 34: Singular Value Decomposition</h2><p>Plan content.</p></main></body></html>', "https://wiki.math.ntnu.no/zxx1003/2026h/lecture_plan");
    expect(schedule.title).toBe("Lecture plan");
    expect(schedule.sourceUpdatedAt).toBe("2026-08-26T07:30:00.000Z");
    const contact = extractHtml('<html><head><title>Demo og modeller | ZZZ1001 er et emne ved NTNU</title></head><body><main><h1>Kontakt</h1><p>Ta kontakt med fagstaben her.</p></main></body></html>', "https://sample.idi.ntnu.no/kontakt.html");
    expect(contact.title).toBe("Kontakt");
    const suffixed = extractHtml('<html><head><title>zxx1003:2026h:exercises - wiki.math.ntnu.no</title></head><body><main><h2>Exercises</h2><p>Exercise plan.</p></main></body></html>', "https://wiki.math.ntnu.no/zxx1003/2026h/exercises");
    expect(suffixed.title).toBe("Exercises");
    const tagged = extractHtml('<html><body><main><h2 class="portlet-title-text">course-details-portlet</h2><h1>Course</h1><script>moment.locale("nb_NO")</script><style>.hidden{display:none}</style><p>Academic text.</p></main></body></html>', "https://example.com/course");
    expect(tagged.markdown).toContain("Academic text");
    expect(tagged.markdown).not.toContain("moment.locale");
    expect(tagged.headings).not.toContain("course-details-portlet");
  });

  it("reads a DokuWiki pageinfo date as upstream modification metadata", () => {
    const page = extractHtml('<html><body><main><h1>Plan</h1><p>Academic plan text.</p></main><footer><div class="pageinfo">2026-08-27, Sample Author</div></footer></body></html>', "https://wiki.math.ntnu.no/zxx1003/2026h/plan");
    expect(page.sourceUpdatedAt).toContain("2026-08-27T00:00:00.000Z");
  });

  it("classifies official, video, and arbitrary external links", () => {
    expect(classifyExternalLink("https://wiki.math.ntnu.no/zxx1003/2026h/start").type).toBe("ntnu_wiki");
    expect(classifyExternalLink("https://panopto.com/view").type).toBe("video_platform");
    expect(classifyExternalLink("https://wikipedia.org/wiki/Graph").type).toBe("external_reference");
  });

  it("chunks by semantic headings rather than fixed character offsets", () => {
    const chunks = semanticChunks("# Start\n\nIntro\n\n## Week 1\n\nGraphs\n\n## Week 2\n\nTrees");
    expect(chunks.map((chunk) => chunk.heading)).toEqual(["Start", "Week 1", "Week 2"]);
  });

  it("extracts a DokuWiki-style weekly lecture plan from headings and bullets", () => {
    const page = extractHtml('<html><body><main><h2>Week 39: Fourier Series</h2><ul><li><strong>Lectures:</strong> 22.09., 24.09.</li><li><strong>Material:</strong> Chapter 3</li><li><strong>Keywords:</strong> orthogonality</li></ul></main></body></html>', "https://wiki.math.ntnu.no/zxx1003/2026h/lecture_plan");
    const schedule = extractSchedule(page);
    expect(schedule[0]).toEqual(expect.objectContaining({ week: "39", topic: "Fourier Series", material: expect.stringContaining("Chapter 3") }));
    expect(schedule[0]?.startsAt).toContain("2026-09-21T22:00:00");
  });

  it("extracts every dated deadline from a wiki exercise table", () => {
    const page = extractHtml(`<html><body><main><table><tr><th>No</th><th>Start</th><th>Topic</th><th>Exercise sheet</th><th>Deadline</th></tr>
      <tr><td>1</td><td>24.08.</td><td>Singular Value Decomposition</td><td></td><td><strong>04.09.</strong></td></tr>
      <tr><td>2</td><td></td><td></td><td></td><td>11.09.</td></tr><tr><td>3</td><td></td><td></td><td></td><td>18.09.</td></tr></table></main></body></html>`, "https://wiki.math.ntnu.no/zxx1003/2026h/exercises");
    const deadlines = extractDeadlines(page);
    expect(deadlines).toHaveLength(3);
    expect(deadlines[0]).toEqual(expect.objectContaining({ title: "Exercise 1 – Singular Value Decomposition", dateText: "04.09." }));
    expect(deadlines[0]?.dueAt).toContain("2026-09-04T21:59:00");
  });

  it("extracts a Norwegian prose deadline with an explicit time", () => {
    const page = extractHtml('<html><body><main><p>Testøving har frist 04.09 kl. 16:00.</p></main></body></html>', "https://sample.idi.ntnu.no/2026h/start");
    expect(extractDeadlines(page)[0]).toEqual(expect.objectContaining({ dueAt: "2026-09-04T14:00:00.000Z" }));
  });

  it("extracts Norwegian named-month deadlines from Canvas announcement prose", () => {
    const page = extractHtml('<html><body><main><p>Frist for demo er mandag 31. august.</p></main></body></html>', "https://canvas.example.edu/courses/103/discussion_topics/203");
    expect(extractDeadlines(page)[0]).toEqual(expect.objectContaining({ dueAt: expect.stringContaining("2026-08-31T21:59:00") }));
  });

  it("assigns an ISO-week start to schedule rows that only contain a week number", () => {
    const page = extractHtml('<html><body><main><table><tr><th>Uke</th><th>Forelesning</th></tr><tr><td>34</td><td>Eksempel A</td></tr></table></main></body></html>', "https://sample.idi.ntnu.no/2026h/forelesn.html");
    expect(extractSchedule(page)[0]).toEqual(expect.objectContaining({ week: "34", startsAt: expect.stringContaining("2026-08-16T22:00:00") }));
  });

  it("does not interpret a raw HTML table as one prose deadline", () => {
    const page = extractHtml('<html><body><main><p>Plan</p></main></body></html>', "https://sample.idi.ntnu.no/ovinger.html");
    page.markdown = '<table><tr><th>Øving</th><th>Tilgjengelig</th><th>Leveringsfrist</th></tr><tr><td>1</td><td>21.08 08:00</td><td>10.09 16:00</td></tr></table>';
    page.tables = [];
    expect(extractDeadlines(page)).toEqual([]);
  });
});
