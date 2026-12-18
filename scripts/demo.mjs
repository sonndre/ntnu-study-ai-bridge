import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const home = await mkdtemp(path.join(tmpdir(), "bridge-demo-Ø sample "));
const client = new Client({ name: "bridge-demo", version: "1" }, { versionNegotiation: { mode: "auto" } });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(import.meta.dirname, "fixtures/canvas-server.mjs"), home],
  stderr: "inherit"
});
async function call(name, args = {}) {
  const response = await client.callTool({ name, arguments: args });
  assert(!response.isError, response.content[0]?.text);
  return response.structuredContent.results ?? response.structuredContent;
}
try {
  console.log("Offline demo · synthetic courses and documents · real MCP over stdio");
  await client.connect(transport);
  assert.deepEqual(await call("study_list_courses"), []);
  const before = await call("study_refresh_courses");
  assert.deepEqual(before.newCanvasIds, ["101"], JSON.stringify(before));
  console.log("1  First refresh    " + before.courses[0].code + " · " + before.courses[0].name);
  assert.equal((await call("study_list_courses")).length, 1);
  const after = await call("study_refresh_courses");
  assert.deepEqual(after.newCanvasIds, ["202"]);
  const { course } = await call("study_course_overview", { course: "reservoir lab" });
  assert.equal(course.canvasId, "202");
  assert.equal(course.lastSynchronized, null);
  console.log("2  New on page two  " + course.code + " · " + course.name + " · " + course.term);
  const sync = await call("study_sync", { courses: [course.code], download_files: false, crawl_websites: false });
  assert.deepEqual(sync.warnings, []);
  assert.equal(sync.courses.length, 1);
  const [hit] = await call("study_search", { query: "reservoir target", courses: ["Reservoir Lab"] });
  const passage = await call("study_read", { id: hit.chunkId });
  assert.match(passage.content, /42 cubic metres/);
  assert.equal(passage.url, "https://canvas.example.edu/courses/202/pages/dispatch");
  assert.equal(passage.documentId, hit.documentId);
  const [match] = await call("study_find_sources", { query: "reservoir target", course: "ZZZ2002 @ Sample B" });
  assert.equal(match.chunkId, hit.chunkId);

  // A title can identify a document without supporting a specific passage.
  assert.doesNotMatch(passage.content, /dispatch/i);
  const [byTitle] = await call("study_search", { query: "dispatch", courses: ["canvas:202"] });
  assert.equal(byTitle.documentId, passage.documentId);
  const [source] = await call("study_find_sources", { query: "dispatch", course: "canvas:202" });
  assert.ok(source, "Title-only search result missing from study_find_sources");
  assert.equal(source.documentId, byTitle.documentId);
  assert.equal(source.url, byTitle.url);
  assert.equal(source.matchType, "title");
  assert.equal(source.chunkId, null);

  const ambiguous = await client.callTool({ name: "study_course_overview", arguments: { course: "ZZZ1001" } });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /Ambiguous.*canvas:101.*canvas:303/);
  const chosen = await call("study_course_overview", { course: "ZZZ1001 @ Sample C" });
  assert.equal(chosen.course.canvasId, "303");
  assert.equal(chosen.course.lastSynchronized, null);

  // A forbidden Files listing leaves accessible pages fresh, with a visible warning.
  const partial = await call("study_sync", { courses: ["canvas:303"], download_files: false, crawl_websites: false });
  assert.ok(partial.warnings.some(warning => /403/.test(warning.message)), "Missing Files permission warning");
  const [available] = await call("study_search", { query: "calibrate", courses: ["canvas:303"] });
  assert.equal(available.url, "https://canvas.example.edu/courses/303/pages/lab");
  const listed = (await call("study_list_courses")).find(item => item.canvasId === "303");
  const refreshed = (await call("study_course_overview", { course: "canvas:303" })).course;
  const { coverage } = await call("study_briefing", { mark_seen: false });
  const covered = coverage.find(item => item.selector === "canvas:303");
  assert.ok(covered, "Missing partial course in briefing coverage");
  const timestamp = Date.parse(listed.lastSynchronized);
  assert.ok(timestamp >= Date.parse(partial.startedAt) && timestamp <= Date.parse(partial.completedAt),
    "Course timestamp should reflect the partial refresh");
  for (const item of [listed, refreshed, covered]) {
    assert.equal(item.syncStatus, "partial");
    assert.equal(item.lastSynchronized, listed.lastSynchronized);
  }
  assert.equal(covered.stale, false);
  console.log("3  Matched passage  " + hit.snippet.replace(/\s+/g, " "));
  console.log("4  Verified source  " + passage.title + " · " + passage.url + " · " + passage.chunkId);
} finally {
  await client.close().catch(() => undefined);
  await rm(home, { recursive: true, force: true });
}
