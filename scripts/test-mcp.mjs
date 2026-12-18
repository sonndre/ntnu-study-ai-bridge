import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appHome = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-mcp-"));
const concurrentHome = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-concurrent-"));
const testCommand = process.env.MCP_TEST_COMMAND ?? process.execPath;
const testEntry = process.env.MCP_TEST_ENTRY ?? path.join(projectRoot, "dist", "mcp-entry.js");
const client = new Client(
  { name: "ntnu-study-ai-black-box-test", version: "1.0.0" },
  { versionNegotiation: { mode: "auto" } },
);

try {
  const transport = new StdioClientTransport({
    command: testCommand,
    args: [testEntry],
    cwd: projectRoot,
    env: {
      ...process.env,
      NTNU_STUDY_AI_HOME: appHome,
      LOG_LEVEL: "silent",
    },
    stderr: "pipe",
  });

  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  await client.connect(transport);

  const { tools } = await client.listTools();
  const toolNames = new Set(tools.map((tool) => tool.name));
  for (const required of [
    "study_status",
    "study_refresh_courses", "study_suggest_sources", "study_add_source",
    "study_begin_login",
    "study_list_courses",
    "study_course_overview",
    "study_course_sources",
    "study_course_structure",
    "study_start_sync",
    "study_sync_status",
    "study_sync",
    "study_search",
    "study_read",
    "study_get_page",
    "study_get_file_text",
    "study_upcoming_deadlines",
    "study_schedule",
    "study_recent_changes",
    "study_briefing",
    "study_disable_legacy_daily_task",
    "study_find_sources",
  ]) {
    assert(toolNames.has(required), `MCP tool is missing: ${required}`);
  }

  const manifest = JSON.parse(await readFile(path.join(projectRoot, "mcpb/manifest.json"), "utf8"));
  const pkg = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  assert.deepEqual([...toolNames].sort(), manifest.tools.map(t => t.name).sort());
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual(manifest.compatibility.runtimes.node, pkg.engines.node);
  const status = await client.callTool({ name: "study_status", arguments: {} });
  assert.equal(status.isError, undefined);
  assert(status.content.some((item) => item.type === "text"));

  const emptyCourses = await client.callTool({ name: "study_list_courses", arguments: {} });
  assert.equal(emptyCourses.isError, undefined);

  assert.equal(status.structuredContent.version, pkg.version);
  assert.deepEqual(emptyCourses.structuredContent.results, []);
  const offline = await client.callTool({ name: "study_refresh_courses", arguments: {} });
  assert.equal(offline.structuredContent.refreshed, false);
  assert.match(offline.structuredContent.error, /study_begin_login/);
  const typo = await client.callTool({ name: "study_search", arguments: { query: "test", course: "ZZZ9999" } });
  assert.equal(typo.isError, true, "A misspelled filter must never broaden a search");
  const unknown = await client.callTool({ name: "study_suggest_sources", arguments: { course: "ZZZ9999" } });
  assert.equal(unknown.structuredContent.cachedCourse, false);
  assert.equal(unknown.structuredContent.catalogue.status, "not_checked");
  const blocked = await client.callTool({ name: "study_add_source", arguments: { course: "ZZZ9999", url: "https://wiki.math.ntnu.no/zzz9999/start" } });
  assert.equal(blocked.isError, true);
  const { resources } = await client.listResources();
  const { resourceTemplates } = await client.listResourceTemplates();
  assert(Array.isArray(resources), "Static MCP resource listing failed");
  assert(resourceTemplates.length >= 2, "Expected the course and document MCP resource templates");

  await client.close();

  const concurrentErrors = [];
  await Promise.all(Array.from({ length: 3 }, async (_unused, index) => {
    const concurrentClient = new Client(
      { name: `ntnu-study-ai-concurrent-${index + 1}`, version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    const concurrentTransport = new StdioClientTransport({
      command: testCommand,
      args: [testEntry],
      cwd: projectRoot,
      env: { ...process.env, NTNU_STUDY_AI_HOME: concurrentHome, LOG_LEVEL: "silent" },
      stderr: "pipe",
    });
    let concurrentStderr = "";
    concurrentTransport.stderr?.on("data", (chunk) => { concurrentStderr += chunk.toString(); });
    try {
      await concurrentClient.connect(concurrentTransport);
      const concurrentStatus = await concurrentClient.callTool({ name: "study_status", arguments: {} });
      assert.equal(concurrentStatus.isError, undefined);
    } catch (error) {
      concurrentErrors.push({ index, error, stderr: concurrentStderr });
    } finally {
      await concurrentClient.close().catch(() => undefined);
    }
  }));
  assert.equal(concurrentErrors.length, 0, `Concurrent MCP copies failed: ${JSON.stringify(concurrentErrors)}`);
  process.stdout.write(
    `MCP handshake passed: ${tools.length} tools, ${resources.length} resources, ${resourceTemplates.length} templates; 3 concurrent copies passed.\n`,
  );

  if (stderr && !stderr.includes("ExperimentalWarning")) {
    process.stderr.write(stderr);
  }
} finally {
  await client.close().catch(() => undefined);
  await rm(appHome, { recursive: true, force: true });
  await rm(concurrentHome, { recursive: true, force: true });
}
