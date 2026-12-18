import { expect, it, onTestFinished } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { semanticChunks } from "../src/content/chunk.js";
import { StudyDatabase } from "../src/database.js";
import { mcpHandlers } from "../src/mcp.js";
import { appPaths } from "../src/paths.js";
import { StudyService } from "../src/service.js";

function syntheticIndex() {
  const db = new StudyDatabase(":memory:");
  onTestFinished(() => db.close());
  const tools = mcpHandlers(new StudyService(db, DEFAULT_CONFIG, appPaths("test-data/unused")));
  function add(id: string, title: string, content: string, canvasId = "7") {
    const rootUrl = "https://canvas.example.invalid/courses/" + canvasId;
    const course = db.upsertCourse({ canvasId, code: "ZZZ9001", name: "Synthetic", term: canvasId === "7" ? "New" : "Old", state: "current", canvasUrl: rootUrl });
    const source = db.upsertSource({ courseId: course.id, type: "canvas", authority: "authoritative", title: "Canvas", rootUrl, canonicalUrl: rootUrl });
    return db.upsertDocument({
      courseId: course.id, sourceId: source.id, externalId: id, kind: "canvas_page",
      title, content, authority: "authoritative", url: rootUrl + "/pages/" + id
    }, semanticChunks(content)).record;
  }
  return { db, tools, add };
}

it("returns a title once at document level without attributing it to an unrelated passage", () => {
  const { db, tools, add } = syntheticIndex();
  const target = add("guide", "Spillway capacity", "## Page 1\n\nSymbols\n\n## Page 2\n\nUnits");
  add("other", "Spillway capacity", "Earlier edition", "8");
  add("mixed", "Spillway", "Capacity");
  const removed = add("deleted", "Spillway capacity", "Withdrawn");
  db.raw.prepare("UPDATE documents SET removed_at='2099-01-01' WHERE id=?").run(removed.id);
  const query = "spillway capacity";
  expect(db.search(query, { contentOnly: true, courses: ["canvas:7"] })).toEqual([]);
  const hits = tools.findSources({ query, course: "ZZZ9001 @ New" });
  expect(hits).toMatchObject([{
    matchType: "title", chunkId: null, locator: null, section: null, documentId: target.id,
    title: target.title, snippet: target.title, canvasId: "7", term: "New", url: target.url
  }]);
  expect(tools.read({ id: String(hits[0]!.documentId) })).toMatchObject({ content: target.content });
});

it("ranks a matching passage before title hits and preserves the exact chunk for reading", () => {
  const { tools, add } = syntheticIndex();
  const titleOnly = add("guide", "Spillway", "## Page 1\n\nSymbols\n\n## Page 2\n\nUnits");
  const passage = add("note", "Spillway design", "## Page 1\n\nSymbols\n\n## Page 2\n\nSpillway flow is measured here.");
  const request = { course: "canvas:7", query: "spillway" };
  const hits = tools.findSources(request);
  expect(hits).toMatchObject([
    { matchType: "passage", documentId: passage.id, locator: "Page 2", section: "Page 2", chunkId: expect.any(String) },
    { matchType: "title", documentId: titleOnly.id, chunkId: null }
  ]);
  expect(tools.read({ id: String(hits[0]!.chunkId) })).toMatchObject({ documentId: passage.id, content: "## Page 2\n\nSpillway flow is measured here." });
  expect(tools.findSources({ ...request, limit: 1 })).toEqual([hits[0]]);
});
