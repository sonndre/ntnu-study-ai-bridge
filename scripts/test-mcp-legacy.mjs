import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appHome = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-legacy-"));
const command = process.env.MCP_TEST_COMMAND ?? process.execPath;
const entry = process.env.MCP_TEST_ENTRY ?? path.join(projectRoot, "dist", "mcp-entry.js");
const child = spawn(command, [entry], {
  cwd: projectRoot,
  env: { ...process.env, NTNU_STUDY_AI_HOME: appHome },
  stdio: ["pipe", "pipe", "pipe"],
});
const lines = readline.createInterface({ input: child.stdout });
const pending = new Map();
let stderr = "";
child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  const waiter = pending.get(message.id);
  if (waiter) {
    pending.delete(message.id);
    waiter.resolve(message);
  }
});

function request(id, method, params) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timed out waiting for ${method}. stderr: ${stderr}`));
    }, 30_000);
    pending.set(id, {
      resolve(message) {
        clearTimeout(timer);
        resolve(message);
      },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

try {
  const initialized = await request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "legacy-claude-shape-test", version: "1.0.0" },
  });
  assert.equal(initialized.result.protocolVersion, "2025-06-18");
  const auditDatabase = new DatabaseSync(path.join(appHome, "data", "study.db"));
  assert.equal((auditDatabase.prepare("SELECT COUNT(*) AS count FROM sync_runs").get()).count, 0, "Automatic sync began before the MCP initialized handshake");
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);

  const listed = await request(2, "tools/list", {});
  assert.equal(listed.result.tools.length, 22);
  assert.equal((auditDatabase.prepare("SELECT COUNT(*) AS count FROM sync_runs").get()).count, 0, "Automatic sync must be opt-in on a fresh profile");
  const status = await request(3, "tools/call", { name: "study_status", arguments: {} });
  assert.equal(status.result.isError, undefined);
  auditDatabase.close();
  process.stdout.write("Legacy Claude-shaped MCP handshake passed: 22 tools, offline startup, and study_status.\n");
} finally {
  child.stdin.end();
  await new Promise((resolve) => child.once("exit", resolve));
  lines.close();
  await rm(appHome, { recursive: true, force: true });
}
