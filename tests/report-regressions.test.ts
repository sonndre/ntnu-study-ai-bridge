import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractDeadlines } from "../src/content/deadline.js";
import { extractHtml } from "../src/content/html.js";
import { semanticChunks } from "../src/content/chunk.js";
import { fileContentChanged, isNoOpFileChange } from "../src/content/file-changes.js";
import { StudyDatabase } from "../src/database.js";
import { repairCachedIndex } from "../src/index-repair.js";
import { StudyService } from "../src/service.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { appPaths } from "../src/paths.js";

describe("Synthetic regression cases", () => {
  it("chooses 31 August, not group size 7-8 or the later publication date 1/9", () => {
    const page = extractHtml('<main><p>Demo har frist mandag 31. august. Bruk 7-8 testverdier. Ny prøve tirsdag 1/9.</p></main>', "https://canvas.example.edu/courses/1/discussion_topics/2");
    page.sourceUpdatedAt = "2026-08-28T12:00:00Z";
    expect(extractDeadlines(page)).toEqual([expect.objectContaining({ dateText: "31. august", dueAt: "2026-08-31T21:59:00.000Z" })]);
  });

  it.each(["7-8 personer", "øvinger 1-3", "kapittel 10-12"])("does not invent a deadline from %s", (range) => {
    expect(extractDeadlines(extractHtml(`<main><p>Frist: ${range}, mer informasjon kommer.</p></main>`, "https://example.com/2026h/start"))).toEqual([]);
  });

  it.each(["31.08.2026", "31/08/2026", "31-08-2026", "2026-08-31"])("retains unambiguous numeric date %s", date => {
    expect(extractDeadlines(extractHtml(`<main><p>Frist ${date} kl. 16:00.</p></main>`, "https://example.com/2026h/start"))[0]?.dueAt).toBe("2026-08-31T14:00:00.000Z");
  });

  it("distinguishes byte changes from timestamp-format differences", () => {
    const before = { content_hash: "same-sha", size: 42, source_updated_at: "2026-08-26T17:53:05.000Z" };
    const after = { contentHash: "same-sha", size: 42, updatedAt: "2026-08-26T17:53:05Z" };
    expect(fileContentChanged(before, after)).toBe(false);
    expect(isNoOpFileChange({ entityType: "file", changeType: "changed", before, after })).toBe(true);
    expect(fileContentChanged(before, { ...after, contentHash: "changed-bytes" })).toBe(true);
  });

  it("names each mandatory activity once instead of repeating the course title", async () => {
    const database = new StudyDatabase(":memory:");
    const course = database.upsertCourse({ canvasId: "1", code: "TEST1000", name: "Course name", state: "current", canvasUrl: "https://canvas.example.edu/courses/1" });
    const source = database.upsertSource({ courseId: course.id, type: "ntnu_course_site", authority: "authoritative", title: "Course", rootUrl: "https://www.ntnu.no/studier/emner/TEST1000", canonicalUrl: "https://www.ntnu.no/studier/emner/TEST1000", allowedHosts: ["www.ntnu.no"], allowedPathPrefixes: ["/studier/emner/TEST1000"] });
    const content = "# Course name\n\n## Obligatoriske aktiviteter\n\n- Test A\n- Test B\n- Test A";
    database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "page", kind: "ntnu_course_site", authority: "authoritative", title: "Course name", url: source.rootUrl, content }, semanticChunks(content));
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/mandatory"));
    const briefing = await service.briefing({ markSeen: false });
    expect((briefing.mandatoryActivities as Array<Record<string, unknown>>).map(item => item.title)).toEqual(["Test A", "Test B"]);
    database.close();
  });

  it("repairs cached headings, notebook JSON, and wrong deadlines without inventing source changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ntnu-repair-test-"));
    const database = new StudyDatabase(path.join(root, "study.db"));
    try {
      const course = database.upsertCourse({ canvasId: "1", code: "ZXX1003", name: "Course", state: "current", canvasUrl: "https://canvas.example.edu/courses/1" });
      const source = database.upsertSource({ courseId: course.id, type: "ntnu_wiki", authority: "official_course_material", title: "Wiki", rootUrl: "https://wiki.math.ntnu.no/zxx1003/2026h/start", canonicalUrl: "https://wiki.math.ntnu.no/zxx1003/2026h/start", allowedHosts: ["wiki.math.ntnu.no"], allowedPathPrefixes: ["/zxx1003/2026h/"] });
      const htmlPath = path.join(root, "exam.html");
      await writeFile(htmlPath, '<title>zxx1003:2026h:exam - wiki.math.ntnu.no</title><main><p>Exam information and allowed material.</p></main>');
      const page = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "exam", kind: "ntnu_wiki", authority: "official_course_material", title: "zxx1003:2026h:exam", url: "https://wiki.math.ntnu.no/zxx1003/2026h/exam", content: "Old title", rawHtmlPath: htmlPath }, semanticChunks("Old title"));
      const notebookPath = path.join(root, "tensor.ipynb");
      const raw = JSON.stringify({ cells: [{ cell_type: "markdown", source: ["# Tensor notes\n", "Readable mathematics"] }], metadata: {} });
      await writeFile(notebookPath, raw);
      const notebook = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "notebook", kind: "website_file", authority: "official_course_material", title: "tensor.ipynb", content: raw }, semanticChunks(raw));
      database.raw.prepare("INSERT INTO files(id,course_id,source_id,external_id,name,source_url,local_path,extracted_document_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run("file", course.id, source.id, "file", "tensor.ipynb", "https://wiki.math.ntnu.no/tensor.ipynb", notebookPath, notebook.record.id, new Date().toISOString(), new Date().toISOString());
      const announcement = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "announcement", kind: "canvas_announcement", authority: "authoritative", title: "Frist for demo", url: "https://canvas.example.edu/courses/1/discussion_topics/2", content: "Demo har frist mandag 31. august. Bruk 7-8 testverdier. Ny prøve tirsdag 1/9.", sourceUpdatedAt: "2026-08-28T12:00:00Z" }, []);
      database.raw.prepare("INSERT INTO deadlines(id,course_id,document_id,title,due_at,date_text,source_type,confidence,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run("wrong", course.id, announcement.record.id, "Frist for demo", "2026-08-07T21:59:00Z", "7-8", "canvas_announcement", "authoritative", new Date().toISOString());
      const table = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "table", kind: "ntnu_wiki", authority: "official_course_material", title: "Table without retained HTML", content: "| Exercise | Deadline |\n| --- | --- |\n| 1 | 10.09.2026 |" }, []);
      database.raw.prepare("INSERT INTO deadlines(id,course_id,document_id,title,due_at,date_text,source_type,confidence,updated_at) VALUES(?,?,?,?,?,?,?,?,?)").run("retained", course.id, table.record.id, "Exercise 1", "2026-09-10T21:59:00.000Z", "10.09.2026", "course_webpage", "informational", new Date().toISOString());
      const initialChanges = database.stats().changes;
      expect(await repairCachedIndex(database, "Europe/Oslo", "test")).toEqual([]);
      expect(database.getDocument(page.record.id)).toMatchObject({ title: "Exam", metadata: { headings: ["Exam"], headingSource: "page_title_fallback" } });
      const service = new StudyService(database, DEFAULT_CONFIG, appPaths(root));
      expect(service.getPage(page.record.id).headingSource).toBe("page_title_fallback");
      expect(database.getDocument(notebook.record.id)).toMatchObject({ content: "# Tensor notes\nReadable mathematics", metadata: { extraction: { format: "jupyter-notebook" } } });
      expect(database.raw.prepare("SELECT due_at FROM deadlines WHERE document_id=?").get(announcement.record.id)).toMatchObject({ due_at: "2026-08-31T21:59:00.000Z" });
      expect(database.raw.prepare("SELECT due_at FROM deadlines WHERE id='retained'").get()).toMatchObject({ due_at: "2026-09-10T21:59:00.000Z" });
      expect(database.stats().changes).toBe(initialChanges);
      expect((await database.healthStatus()).integrity).toBe("ok");
      expect(await repairCachedIndex(database, "Europe/Oslo", "test-again")).toEqual([]);
    } finally { database.close(); await rm(root, { recursive: true, force: true }); }
  });
});
