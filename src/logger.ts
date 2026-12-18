import pino, { type Logger } from "pino";
import type { AppPaths } from "./paths.js";

const redact = {
  paths: [
    "password",
    "credentials",
    "cookie",
    "cookies",
    "headers.authorization",
    "headers.cookie",
    "csrf",
    "csrfToken",
    "storageState"
  ],
  censor: "[REDACTED]"
};

export function createLogger(paths: AppPaths, quiet = false): Logger {
  const streams: pino.StreamEntry[] = [{ stream: pino.destination({ dest: paths.logFile, sync: false }) }];
  if (!quiet) streams.unshift({ level: "info", stream: process.stderr });
  return pino({ level: process.env.NTNU_STUDY_AI_LOG_LEVEL ?? "info", redact }, pino.multistream(streams));
}
