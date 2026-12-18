import path from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { mkdir } from "node:fs/promises";

export interface AppPaths {
  root: string;
  config: string;
  database: string;
  browserProfile: string;
  courses: string;
  downloads: string;
  extracted: string;
  raw: string;
  exports: string;
  logs: string;
  logFile: string;
  dailyReport: string;
}

export function appPaths(rootOverride?: string): AppPaths {
  const localAppData = process.env.LOCALAPPDATA ?? process.env.APPDATA;
  const root = path.resolve(
    rootOverride ??
      process.env.NTNU_STUDY_AI_HOME ??
      (localAppData ? path.join(localAppData, "NTNUStudyAI-Portfolio") : path.join(homedir(), ".ntnu-study-ai-portfolio"))
  );
  const data = path.join(root, "data");
  return {
    root,
    config: path.join(root, "config.json"),
    database: path.join(data, "study.db"),
    browserProfile: path.join(root, "browser-profile"),
    courses: path.join(data, "courses"),
    downloads: path.join(data, "downloads"),
    extracted: path.join(data, "extracted"),
    raw: path.join(data, "raw"),
    exports: path.join(data, "exports"),
    logs: path.join(root, "logs"),
    logFile: path.join(root, "logs", "ntnu-study-ai.log"),
    dailyReport: path.join(root, "daily-change-report.md")
  };
}

export async function ensureAppDirectories(paths: AppPaths): Promise<void> {
  await Promise.all(
    [paths.root, path.dirname(paths.database), paths.courses, paths.downloads, paths.extracted, paths.raw, paths.exports, paths.logs].map(
      (directory) => mkdir(directory, { recursive: true })
    )
  );
}

export function hasBrowserProfile(paths: AppPaths): boolean {
  return existsSync(paths.browserProfile);
}
