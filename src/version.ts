import { createRequire } from "node:module";

// Both dist/ and the packaged server/ sit next to the runtime package.json.
export const version: string = createRequire(import.meta.url)("../package.json").version;
