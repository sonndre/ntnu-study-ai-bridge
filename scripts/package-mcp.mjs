import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run the packager through npm run package:mcp");
if (process.platform !== "win32") {
  throw new Error("Build the Windows MCPB on Windows so its native dependencies match the host.");
}
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const manifest = JSON.parse(await readFile(path.join(root, "mcpb", "manifest.json"), "utf8"));
if (manifest.version !== pkg.version || manifest.name !== pkg.name ||
    manifest.compatibility.runtimes.node !== pkg.engines.node) {
  throw new Error("Align the MCPB manifest's name, version and Node range with package.json.");
}

const output = path.join(root, `${pkg.name}-${pkg.version}.mcpb`);
const packager = path.join(root, "node_modules", "@anthropic-ai", "mcpb", "dist", "cli", "cli.js");
const stage = await mkdtemp(path.join(root, "dist-mcpb-"));
try {
  // Stage only compiled code and locked dependencies, never a local profile or working tree.
  for (const file of ["package.json", "package-lock.json", "LICENSE"]) {
    await cp(path.join(root, file), path.join(stage, file));
  }
  await cp(path.join(root, "dist"), path.join(stage, "server"), { recursive: true });
  await cp(path.join(root, "mcpb", "mcp-bootstrap.cjs"), path.join(stage, "server", "mcp-bootstrap.cjs"));
  await cp(path.join(root, "mcpb", "manifest.json"), path.join(stage, "manifest.json"));
  execFileSync(process.execPath, [npm, "ci", "--omit=dev", "--ignore-scripts", "--offline", "--no-audit", "--no-fund"],
    { cwd: stage, stdio: "inherit" });

  const { name, version, type, engines, dependencies, license } = pkg;
  const runtime = { name, version, type, private: true, engines, dependencies, license };
  await writeFile(path.join(stage, "package.json"), JSON.stringify(runtime, null, 2));
  await writeFile(path.join(stage, ".mcpbignore"), "node_modules/.package-lock.json\n");
  execFileSync(process.execPath, [packager, "pack", stage, output], { cwd: root, stdio: "inherit" });
} finally {
  if (path.dirname(stage) !== root) throw new Error("Invalid MCPB staging directory");
  await rm(stage, { recursive: true, force: true, maxRetries: 3 });
}
