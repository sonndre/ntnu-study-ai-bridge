import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase, migrationCount } from "../src/database.js";
import { appPaths } from "../src/paths.js";
import { StudyService } from "../src/service.js";
import { semanticChunks } from "../src/content/chunk.js";
import { stableId } from "../src/utils.js";

function fixture() {
  const database = new StudyDatabase(":memory:");
  const course = database.upsertCourse({ canvasId: "101", code: "ZZZ1001", name: "Demo og modeller", term: "2026H", state: "current", canvasUrl: "https://canvas.example.edu/courses/101" });
  const source = database.upsertSource({ courseId: course.id, type: "canvas", authority: "authoritative", title: "Canvas", rootUrl: course.canvasUrl!, canonicalUrl: course.canvasUrl!, allowedHosts: ["canvas.example.edu"], allowedPathPrefixes: ["/courses/101"] });
  return { database, course, source };
}

describe("local knowledge database", () => {
  it("applies every schema migration", () => {
    const { database } = fixture();
    expect(database.health()).toEqual(expect.objectContaining({ ok: true, migrationVersion: migrationCount() }));
    database.close();
  });

  it("coordinates expiring operation leases across database connections", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-lease-"));
    const filename = path.join(root, "study.db");
    const first = new StudyDatabase(filename);
    const second = new StudyDatabase(filename);
    const acquiredAt = new Date("2026-08-20T10:00:00Z");
    expect(first.acquireLease("sync", "first", 60_000, acquiredAt)).toBe(true);
    expect(second.acquireLease("sync", "second", 60_000, new Date("2026-08-20T10:00:30Z"))).toBe(false);
    expect(second.acquireLease("sync", "second", 60_000, new Date("2026-08-20T10:01:01Z"))).toBe(true);
    expect(second.renewLease("sync", "second", 60_000, new Date("2026-08-20T10:01:30Z"))).toBe(true);
    expect(first.releaseLease("sync", "first")).toBe(false);
    expect(second.releaseLease("sync", "second")).toBe(true);
    first.close();
    second.close();
    await rm(root, { recursive: true, force: true });
  });

  it("associates course, source, document, and outbound source graph edges", () => {
    const { database, course, source } = fixture();
    const wiki = database.upsertSource({ courseId: course.id, type: "ntnu_wiki", authority: "official_course_material", title: "Math Wiki", rootUrl: "https://wiki.math.ntnu.no/zzz1001/2026h/start", canonicalUrl: "https://wiki.math.ntnu.no/zzz1001/2026h/start", allowedHosts: ["wiki.math.ntnu.no"], allowedPathPrefixes: ["/zzz1001/2026h/"] });
    const document = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "front", kind: "canvas_page", authority: "authoritative", title: "Front", content: "Official homepage", url: course.canvasUrl }, semanticChunks("Official homepage"));
    database.replaceLinks(course.id, document.record.id, [{ url: wiki.rootUrl, canonicalUrl: wiki.canonicalUrl, text: "Course site", classification: "ntnu_wiki", isCourseLocal: true, toSourceId: wiki.id }]);
    const row = database.raw.prepare("SELECT course_id,from_document_id,to_source_id FROM links").get() as Record<string, unknown>;
    expect(row).toEqual(expect.objectContaining({ course_id: course.id, from_document_id: document.record.id, to_source_id: wiki.id }));
    database.close();
  });

  it("ranks FTS search over indexed semantic chunks", () => {
    const { database, course, source } = fixture();
    database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "algorithms", kind: "canvas_page", authority: "authoritative", title: "Shortest paths", content: "Dijkstra finds shortest paths in graphs." }, semanticChunks("# Dijkstra\n\nDijkstra finds shortest paths in graphs."));
    const results = database.search("Dijkstra shortest", { courses: ["ZZZ1001"] });
    expect(results[0]).toEqual(expect.objectContaining({ courseCode: "ZZZ1001", title: "Shortest paths" }));
    expect(results[0]?.snippet).toContain("«Dijkstra»");
    database.close();
  });

  it("matches Norwegian inflections with prefix search and supports file aliases", () => {
    const { database, course, source } = fixture();
    const document = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "requirements", kind: "canvas_file", authority: "official_course_material", title: "Krav", content: "Obligatoriske aktiviteter og øvinger må være godkjent." }, semanticChunks("Obligatoriske aktiviteter og øvinger må være godkjent."));
    database.raw.prepare("INSERT INTO files(id,course_id,source_id,external_id,name,source_url,extracted_document_id,metadata_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))").run("file-visible", course.id, source.id, "99", "krav.pdf", "https://canvas.example.edu/files/99", document.record.id, "{}");
    expect(database.search("obligatorisk aktivitet", { sourceTypes: ["file"] })[0]).toEqual(expect.objectContaining({ fileId: "file-visible", sourceType: "canvas_file" }));
    expect(database.search("øvinger", { sourceTypes: ["canvas_file"] })).toHaveLength(1);
    database.close();
  });

  it("highlights terms without corrupting Markdown link destinations", () => {
    const { database, course, source } = fixture();
    database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "links", kind: "canvas_page", authority: "authoritative", title: "Øvinger", content: "Se ovinger på [kurssiden](https://sample.idi.ntnu.no/ovinger.html) for oppgaver." }, semanticChunks("Se ovinger på [kurssiden](https://sample.idi.ntnu.no/ovinger.html) for oppgaver."));
    const snippet = database.search("oving")[0]!.snippet;
    expect(snippet).toContain("https://sample.idi.ntnu.no/ovinger.html");
    expect(snippet).not.toContain("/«oving");
    expect(snippet).toContain("«ovinger»");
    database.close();
  });

  it("can rank source chunks by their own content instead of a shared document title", () => {
    const { database, course, source } = fixture();
    database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "plan", kind: "canvas_page", authority: "authoritative", title: "Singular Value Decomposition plan", content: "# Week 39\n\nFourier series only." }, semanticChunks("# Week 39\n\nFourier series only."));
    database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "svd", kind: "canvas_page", authority: "authoritative", title: "Lecture notes", content: "# Matrix factorization\n\nSingular value decomposition and SVD." }, semanticChunks("# Matrix factorization\n\nSingular value decomposition and SVD."));
    const results = database.search("singular value decomposition", { contentOnly: true });
    expect(results).toHaveLength(1);
    expect(results[0]?.title).toBe("Lecture notes");
    database.close();
  });

  it("refreshes the FTS title when page metadata changes without a content change", () => {
    const { database, course, source } = fixture();
    const base = { courseId: course.id, sourceId: source.id, externalId: "contact", kind: "canvas_page", authority: "authoritative" as const, content: "Staff contact details" };
    database.upsertDocument({ ...base, title: "ta kontakt" }, semanticChunks(base.content));
    expect(database.upsertDocument({ ...base, title: "Kontakt" }, semanticChunks(base.content)).change).toBe("unchanged");
    expect(database.search("Kontakt")[0]).toEqual(expect.objectContaining({ title: "Kontakt" }));
    database.close();
  });

  it("skips unchanged documents during incremental sync", () => {
    const { database, course, source } = fixture();
    const input = { courseId: course.id, sourceId: source.id, externalId: "page", kind: "canvas_page", authority: "authoritative" as const, title: "Page", content: "Same content" };
    expect(database.upsertDocument(input, semanticChunks(input.content)).change).toBe("added");
    expect(database.upsertDocument(input, semanticChunks(input.content)).change).toBe("unchanged");
    expect(database.raw.prepare("SELECT COUNT(*) AS count FROM changes").get()).toEqual(expect.objectContaining({ count: 1 }));
    database.close();
  });

  it("detects website content changes by hash", () => {
    const { database, course } = fixture();
    const source = database.upsertSource({ courseId: course.id, type: "ntnu_course_site", authority: "official_course_material", title: "Site", rootUrl: "https://www.ntnu.no/zzz1001", canonicalUrl: "https://www.ntnu.no/zzz1001", allowedHosts: ["www.ntnu.no"], allowedPathPrefixes: ["/zzz1001/"] });
    const base = { courseId: course.id, sourceId: source.id, externalId: "https://www.ntnu.no/zzz1001/week1", kind: "ntnu_course_site", authority: "official_course_material" as const, title: "Week 1" };
    database.upsertDocument({ ...base, content: "Old schedule" }, semanticChunks("Old schedule"));
    expect(database.upsertDocument({ ...base, content: "Changed schedule" }, semanticChunks("Changed schedule")).change).toBe("updated");
    database.close();
  });

  it("detects Canvas page changes by hash", () => {
    const { database, course, source } = fixture();
    const base = { courseId: course.id, sourceId: source.id, externalId: "canvas-page-9", kind: "canvas_page", authority: "authoritative" as const, title: "Exam" };
    database.upsertDocument({ ...base, content: "Exam covers chapters 1-4" }, semanticChunks("Exam covers chapters 1-4"));
    expect(database.upsertDocument({ ...base, content: "Exam covers chapters 1-5" }, semanticChunks("Exam covers chapters 1-5")).change).toBe("updated");
    const change = database.raw.prepare("SELECT change_type FROM changes ORDER BY id DESC LIMIT 1").get();
    expect(change).toEqual(expect.objectContaining({ change_type: "changed" }));
    database.close();
  });

  it("serves overview, deadlines, and recent changes from normalized data", () => {
    const { database, course, source } = fixture();
    const document = database.upsertDocument({ courseId: course.id, sourceId: source.id, externalId: "overview", kind: "canvas", authority: "authoritative", title: "Overview", content: "Graph algorithms course" }, semanticChunks("Graph algorithms course"));
    const assignmentId = stableId("assignment", course.id, "12");
    database.raw.prepare("INSERT INTO assignments(id,course_id,canvas_id,name,description,due_at,submission_types_json,raw_json,content_hash,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(assignmentId, course.id, "12", "Exercise 1", "", "2026-08-25T10:00:00Z", "[]", "{}", "x", "2026-08-20T10:00:00Z");
    database.raw.prepare("INSERT INTO deadlines(id,course_id,assignment_id,title,due_at,source_type,confidence,updated_at) VALUES(?,?,?,?,?,'canvas_assignment','authoritative',?)").run("deadline_1", course.id, assignmentId, "Exercise 1", "2026-08-25T10:00:00Z", "2026-08-20T10:00:00Z");
    database.recordChange({ courseId: course.id, sourceId: source.id, documentId: document.record.id, entityType: "document", entityId: document.record.id, changeType: "new", title: "Overview" });
    const service = new StudyService(database, DEFAULT_CONFIG, appPaths("test-data/service"));
    expect(service.courseOverview("ZZZ1001")).toEqual(expect.objectContaining({ course: expect.objectContaining({ code: "ZZZ1001" }) }));
    expect(service.upcomingDeadlines({ start: "2026-08-20", end: "2026-08-30" })[0]).toEqual(expect.objectContaining({ confidence: "authoritative" }));
    expect(service.recentChanges("2020-01-01", ["ZZZ1001"]).length).toBeGreaterThan(0);
    database.close();
  });
});
