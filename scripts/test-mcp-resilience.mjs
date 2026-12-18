import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PDFDocument } from "pdf-lib";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { openStudyApp } from "../dist/app.js";
import { saveConfig } from "../dist/config.js";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = await mkdtemp(path.join(os.tmpdir(), "ntnu-mcp-resilience-"));
const badPdf = Buffer.from("%PDF-1.7\nmalformed PDF\n%%EOF");
const pdf = await PDFDocument.create();
pdf.addPage().drawText("A healthy PDF after the malformed file");
const goodPdf = await pdf.save();
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/robots.txt") return res.end("User-agent: *\nAllow: /");
  if (url.pathname.endsWith(".pdf")) {
    res.setHeader("content-type", "application/pdf");
    return res.end(url.pathname.includes("bad") ? badPdf : goodPdf);
  }
  res.setHeader("content-type", "text/html");
  res.end('<main><h1>Course lectures</h1><p>Regression test lecture material.</p><a href="/course/bad.pdf">Malformed PDF</a><a href="/course/good.pdf">Good PDF</a></main>');
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "https://fixture.idi.ntnu.no";
const app = await openStudyApp({ home, quiet: true });
app.database.upsertCourse({ canvasId: "1", code: "TEST1000", name: "Offline fixture", state: "current", canvasUrl: `${origin}/course/start` });
await saveConfig(app.paths, { ...app.service.config, syncOnFirstClaudeLaunchEachDay: true, notifyImportantChanges: false, courses: [{ course: "TEST1000", sources: [{ type: "ntnu_course_site", root: `${origin}/course/start`, allowedHosts: ["fixture.idi.ntnu.no"], allowedPathPrefixes: ["/course/"], maxDepth: 1, maxPages: 4, includePatterns: [], excludePatterns: [] }] }] });
const expired = app.database.startSync({ trigger: "crashed_previous_process" });
app.database.acquireLease("sync", "old-process", 1, new Date("2020-01-01"));
// Same-day stale attempts must not prevent first-launch recovery.
app.database.setMeta("last_daily_sync_attempt_date", new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Oslo" }).format(new Date()));
app.close();

const client = new Client({ name: "mcp-crash-resilience", version: "1" }, { versionNegotiation: { mode: "auto" } });
const transport = new StdioClientTransport({
  command: process.env.MCP_TEST_COMMAND ?? process.execPath,
  args: ["--import", pathToFileURL(path.join(project, "scripts/fixtures/offline-fetch.mjs")).href, process.env.MCP_TEST_ENTRY ?? path.join(project, "dist/mcp-entry.js")],
  env: { ...process.env, NTNU_STUDY_AI_HOME: home, FIXTURE_PORT: String(server.address().port) }, stderr: "pipe"
});
let stderr = "";
transport.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-8_000); });
const durations = [];
async function call(name, args = {}) {
  const start = performance.now();
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15_000 });
  durations.push(performance.now() - start);
  assert(!result.isError, `${name}: ${JSON.stringify(result)}`);
  return result.structuredContent?.results ?? result.structuredContent ?? JSON.parse(result.content[0].text);
}
async function waitForSync(id) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await call("study_status");
    const job = await call("study_sync_status", id ? { run_id: id } : {});
    if (job.status !== "running") return job.status === "idle" ? job.latestRun : job;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Synchronization did not finish");
}
try {
  await client.connect(transport);
  const run = await waitForSync();
  assert.equal(run.status, "completed", JSON.stringify(run));
  assert(run.summary.warnings.some(w => w.message.includes("bad.pdf")), "Malformed file warning missing");
  assert.equal((await call("study_sync_status", { run_id: expired })).status, "failed");
  const hits = await call("study_search", { query: "healthy PDF", source_types: ["file"] });
  assert(hits.some(hit => hit.title === "good.pdf"), "Indexing did not continue after the malformed PDF");
  for (const [download_files, crawl_websites] of [[false, false], [true, false], [false, true], [true, true]]) {
    const launch = await call("study_start_sync", { download_files, crawl_websites });
    assert(launch.started);
    assert.equal((await waitForSync(launch.runId)).status, "completed");
  }
  assert.equal((await client.listTools()).tools.length, 22);
  console.log(`MCP resilience passed: malformed PDF isolated, next PDF indexed, expired job recovered, all 4 sync flag combinations completed; ${durations.length} tool calls, slowest ${Math.ceil(Math.max(...durations))}ms.`);
} catch (error) {
  if (stderr) process.stderr.write(stderr);
  throw error;
} finally {
  await client.close();
  await new Promise(resolve => server.close(resolve));
  await rm(home, { recursive: true, force: true });
}
