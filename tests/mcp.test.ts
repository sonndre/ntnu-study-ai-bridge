import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { semanticChunks } from "../src/content/chunk.js";
import { StudyDatabase } from "../src/database.js";
import { mcpHandlers } from "../src/mcp.js";
import { appPaths } from "../src/paths.js";
import { StudyService } from "../src/service.js";

function handlersFixture() {
  const database = new StudyDatabase(":memory:");
  const course = database.upsertCourse({ canvasId: "101", code: "ZZZ1001", name: "Algorithms", state: "current", canvasUrl: "https://canvas.example.edu/courses/101" });
  const source = database.upsertSource({ courseId: course.id, type: "canvas", authority: "authoritative", title: "Canvas", rootUrl: course.canvasUrl!, canonicalUrl: course.canvasUrl!, allowedHosts: ["canvas.example.edu"], allowedPathPrefixes: ["/courses/101"] });
  const document = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "page", kind: "canvas_page", authority: "authoritative", title: "Dijkstra", url: "https://canvas.example.edu/courses/101/pages/dijkstra", content: "# Shortest paths\n\nDijkstra uses repeated relaxation." }, semanticChunks("# Shortest paths\n\nDijkstra uses repeated relaxation."));
  const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/mcp"));
  return { database, course, document, handlers: mcpHandlers(service) };
}

describe("MCP study handlers", () => {
  it("supports MCP search with provenance", () => {
    const { database, handlers } = handlersFixture();
    expect(handlers.search({ query: "Dijkstra relaxation", courses: ["ZZZ1001"] })[0]).toEqual(expect.objectContaining({ courseCode: "ZZZ1001", url: expect.stringContaining("dijkstra") }));
    database.close();
  });

  it("supports bounded MCP read by chunk identifier", () => {
    const { database, document, handlers } = handlersFixture();
    const chunkId = database.search("Dijkstra")[0]!.chunkId;
    expect(handlers.read({ id: chunkId, length: 40 })).toEqual(expect.objectContaining({ documentId: document.record.id, sourceType: "canvas_page", content: expect.stringContaining("Dijkstra") }));
    database.close();
  });

  it("supports MCP course overview", () => {
    const { database, handlers } = handlersFixture();
    expect(handlers.courseOverview("101")).toEqual(expect.objectContaining({ course: expect.objectContaining({ code: "ZZZ1001" }) }));
    database.close();
  });

  it("exposes file identifiers and accepts a document identifier for file text", () => {
    const { database, course, document, handlers } = handlersFixture();
    const source = database.listSources(course.id)[0]!;
    database.raw.prepare("INSERT INTO files(id,course_id,source_id,external_id,name,mime_type,source_url,extracted_document_id,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))").run("file-1", course.id, source.id, "42", "dijkstra.pdf", "application/pdf", "https://canvas.example.edu/files/42", document.record.id, "{}");
    expect(handlers.courseStructure("ZZZ1001")).toEqual(expect.objectContaining({ canvas: expect.objectContaining({ files: [expect.objectContaining({ fileId: "file-1", documentId: document.record.id })] }) }));
    expect(handlers.getFileText({ document_id: document.record.id })).toEqual(expect.objectContaining({ fileId: "file-1", documentId: document.record.id }));
    database.close();
  });

  it("groups website files under their website source instead of Canvas", () => {
    const { database, course, handlers } = handlersFixture();
    const website = database.upsertSource({ courseId: course.id, type: "ntnu_wiki", manual: true, authority: "official_course_material", title: "Math Wiki", rootUrl: "https://wiki.math.ntnu.no/zzz1001/2026h/start", canonicalUrl: "https://wiki.math.ntnu.no/zzz1001/2026h/start", allowedHosts: ["wiki.math.ntnu.no"], allowedPathPrefixes: ["/zzz1001/2026h/"] });
    database.raw.prepare("INSERT INTO files(id,course_id,source_id,external_id,name,size,source_url,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))").run("wiki-file", course.id, website.id, "lecture.pdf", "lecture.pdf", 1234, "https://wiki.math.ntnu.no/_media/zzz1001/2026h/lecture.pdf", "{}");
    const structure = handlers.courseStructure("ZZZ1001") as { canvas: { files: Array<{ fileId: string }> }; websites: Array<{ files: Array<{ fileId: string }> }> };
    expect(structure.canvas.files.some((file) => file.fileId === "wiki-file")).toBe(false);
    expect(structure.websites.flatMap((site) => site.files)).toContainEqual(expect.objectContaining({ fileId: "wiki-file", size: 1234 }));
    database.close();
  });

  it("exposes total pages, bounds file text, and rejects out-of-range pages", () => {
    const { database, course, handlers } = handlersFixture();
    const source = database.listSources(course.id)[0]!;
    const content = "## Page 1\n\nFirst page text\n\n## Page 2\n\nSecond page text";
    const fileDocument = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "file:pages", kind: "canvas_file", authority: "official_course_material", title: "Pages", content, metadata: { unit: "page", extraction: { pages: 2 } } }, semanticChunks(content));
    database.raw.prepare("INSERT INTO files(id,course_id,source_id,external_id,name,mime_type,source_url,extracted_document_id,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))").run("file-pages", course.id, source.id, "pages", "pages.pdf", "application/pdf", "https://canvas.example.edu/files/pages", fileDocument.record.id, "{}");
    expect(handlers.getFileText({ file_id: "file-pages", pages: "2", offset: 0, length: 6 })).toEqual(expect.objectContaining({ availableUnits: { type: "page", total: 2 }, range: expect.objectContaining({ returned: 6 }) }));
    expect(() => handlers.getFileText({ file_id: "file-pages", pages: "9999" })).toThrow("out of range");
    database.close();
  });

  it("keeps provenance when file extraction fails", () => {
    const { database, course, handlers } = handlersFixture();
    const source = database.listSources(course.id)[0]!;
    database.raw.prepare("INSERT INTO files(id,course_id,source_id,external_id,name,mime_type,source_url,unreadable_reason,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))")
      .run("file-failed", course.id, source.id, "failed", "failed.pdf", "application/pdf", "https://canvas.example.edu/courses/101/files/failed", "Extraction failed", "{}");
    expect(handlers.getFileText({ file_id: "file-failed" })).toEqual(expect.objectContaining({
      course: "ZZZ1001", documentId: null, sourceUrl: expect.stringContaining("files/failed"), availableUnits: { type: "none", total: 0 }
    }));
    database.close();
  });

  it("supports MCP deadline and recent-change queries", () => {
    const { database, course, handlers } = handlersFixture();
    database.raw.prepare("INSERT INTO deadlines(id,course_id,title,due_at,source_type,confidence,updated_at) VALUES(?,?,?,?,?,?,?)").run("d1", course.id, "Exercise", "2026-08-25T10:00:00Z", "canvas_assignment", "authoritative", "2026-08-20T10:00:00Z");
    database.recordChange({ courseId: course.id, entityType: "assignment", entityId: "a1", changeType: "new", title: "Exercise" });
    expect(handlers.deadlines({ start: "2026-08-20", end: "2026-08-30" })).toHaveLength(1);
    expect(handlers.changes({ since: "2020-01-01", courses: ["ZZZ1001"] })).toHaveLength(2);
    database.close();
  });

  it("limits recent changes and gives file changes actionable provenance", () => {
    const { database, course, handlers } = handlersFixture();
    const source = database.listSources(course.id)[0]!;
    database.raw.prepare("UPDATE changes SET detected_at='2020-01-01T00:00:00Z'").run();
    database.raw.prepare("INSERT INTO files(id,course_id,source_id,external_id,name,source_url,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,datetime('now'),datetime('now'))").run("file-change", course.id, source.id, "55", "notes.pdf", "https://canvas.example.edu/courses/101/files/55", "{}");
    database.recordChange({ courseId: course.id, sourceId: source.id, entityType: "file", entityId: "file-change", changeType: "new", title: "notes.pdf" });
    const changes = handlers.changes({ since: "2020-01-01", courses: ["ZZZ1001"], limit: 1 });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual(expect.objectContaining({ entityType: "file", url: "https://canvas.example.edu/courses/101/files/55", documentKind: "canvas_file" }));
    database.close();
  });

  it("keeps course and source context on status warnings", async () => {
    const { database, handlers } = handlersFixture();
    const runId = database.startSync({ test: true });
    database.finishSync(runId, "completed", { startedAt: "2026-08-20T10:00:00Z", completedAt: "2026-08-20T10:01:00Z", courses: [], warnings: [{ course: "ZZZ1001", source: "Canvas", message: "Files area unavailable: Canvas returned 403" }] });
    const status = await handlers.status() as { warnings: Array<{ course?: string; source?: string; message: string }> };
    expect(status.warnings).toContainEqual({ course: "ZZZ1001", source: "Canvas", message: "Files area unavailable: Canvas returned 403" });
    database.close();
  });
});
