import path from "node:path";
import { rm } from "node:fs/promises";

const root = path.resolve(import.meta.dirname, "..");
const target = path.join(root, "dist");
if (root !== process.cwd()) throw new Error("Run clean from the project root");
await rm(target, { recursive: true, force: true });
