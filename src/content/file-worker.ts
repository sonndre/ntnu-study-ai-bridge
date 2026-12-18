import { parentPort, workerData } from "node:worker_threads";
import { extractFileText } from "./files.js";

// Let unhandled internal parser rejections fail this disposable worker, not MCP.
const { filename, data, mimeType } = workerData;
const result = await extractFileText(filename, data, mimeType);
parentPort!.postMessage(result);
