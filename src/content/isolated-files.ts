import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { FileExtraction } from "../types.js";
import { MAX_PARSER_BYTES } from "./files.js";

const EXTRACTION_TIMEOUT_MS = 60_000;

/** One disposable, bounded parser heap per file, never the MCP event loop. */
export async function extractFileTextIsolated(filename: string, data: Uint8Array, mimeType = "", timeoutMs = EXTRACTION_TIMEOUT_MS): Promise<FileExtraction> {
  if (data.byteLength > MAX_PARSER_BYTES) {
    return { text: "", unit: "none", units: [], metadata: {}, unreadableReason: "File exceeds the 128 MiB parser limit" };
  }
  return new Promise((resolve) => {
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (result: FileExtraction) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Wait for termination so repeated files cannot accumulate live heaps.
      void (worker?.terminate() ?? Promise.resolve()).then(() => resolve(result), () => resolve(result));
    };
    const failed = (message: string) => finish({ text: "", unit: "none", units: [], metadata: { isolated: true }, unreadableReason: `Extraction failed: ${message.slice(0, 600)}` });
    try {
      const sourceMode = import.meta.url.endsWith(".ts");
      const entry = new URL(sourceMode ? "./file-worker.ts" : "./file-worker.js", import.meta.url);
      // Use an unnamespaced hook inside this one disposable development worker.
      // tsImport can turn PDF.js imports such as node:util into paths on Node 24.
      // Released bundles load the compiled JS entry with no tsx dependency.
      const bootstrap = sourceMode
        ? `import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href)}).then(m => { m.register(); return import(${JSON.stringify(entry.href)}); })`
        : entry;
      worker = new Worker(bootstrap, {
        eval: sourceMode,
        workerData: { filename, data, mimeType },
        execArgv: ["--unhandled-rejections=strict"],
        resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32 },
        stdout: true,
        stderr: true
      });
      // PDF.js warnings must never contaminate the JSON-RPC stdout transport.
      worker.stdout.resume();
      worker.stderr.resume();
      worker.once("message", (result: FileExtraction) => finish(result));
      worker.once("error", (error) => failed(error instanceof Error ? error.message : String(error)));
      worker.once("exit", (code) => { if (!settled) failed(`Parser worker exited before returning text (code ${code})`); });
      timer = setTimeout(() => failed(`Parser timed out after ${Math.ceil(timeoutMs / 1_000)} seconds; other files can still be indexed`), timeoutMs);
    } catch (error) {
      failed(error instanceof Error ? error.message : String(error));
    }
  });
}
