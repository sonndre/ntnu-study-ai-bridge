import { randomUUID } from "node:crypto";
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { z } from "zod/v4";
import type { AppPaths } from "./paths.js";

const CourseSourceSchema = z.object({
  type: z.enum(["ntnu_wiki", "ntnu_course_site"]).default("ntnu_course_site"),
  root: z.url(),
  allowedHosts: z.array(z.string()).optional(),
  allowedPathPrefixes: z.array(z.string()).optional(),
  maxDepth: z.number().int().min(0).max(10).default(5),
  maxPages: z.number().int().min(1).max(5_000).default(500),
  includePatterns: z.array(z.string()).default([]),
  excludePatterns: z.array(z.string()).default([])
});

const CourseConfigSchema = z.object({
  course: z.string().min(1),
  sources: z.array(CourseSourceSchema).default([])
});

export const AppConfigSchema = z.object({
  canvasBaseUrl: z.url().default("https://canvas.ntnu.no"),
  timezone: z.string().default("Europe/Oslo"),
  downloadFiles: z.boolean().default(true),
  crawlCourseWebsites: z.boolean().default(true),
  syncConcurrency: z.number().int().min(1).max(8).default(2),
  websiteConcurrency: z.number().int().min(1).max(8).default(4),
  currentCoursesOnly: z.boolean().default(true),
  automaticSync: z.boolean().default(false),
  syncIntervalMinutes: z.number().int().min(15).max(10_080).default(60),
  syncOnFirstClaudeLaunchEachDay: z.boolean().default(false),
  notifyImportantChanges: z.boolean().default(false),
  monitorCourseStates: z.array(z.enum(["current", "upcoming", "previous", "unknown"])).min(1).default(["current", "upcoming", "unknown"]),
  websiteAllowlist: z.array(z.string()).default(["canvas.ntnu.no", "wiki.math.ntnu.no", "*.ntnu.no"]),
  websiteMaxDepth: z.number().int().min(0).max(10).default(5),
  websiteMaxPages: z.number().int().min(1).max(5_000).default(500),
  maxDownloadBytes: z.number().int().min(1_048_576).max(2_147_483_648).default(134_217_728),
  courses: z.array(CourseConfigSchema).default([])
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type CourseSourceConfig = z.infer<typeof CourseSourceSchema>;

export const DEFAULT_CONFIG: AppConfig = AppConfigSchema.parse({});

export async function loadConfig(paths: AppPaths): Promise<AppConfig> {
  try {
    const raw = await readFile(paths.config, "utf8");
    return AppConfigSchema.parse(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await saveConfig(paths, DEFAULT_CONFIG);
    return { ...DEFAULT_CONFIG };
  }
}

export async function saveConfig(paths: AppPaths, config: AppConfig): Promise<void> {
  const validated = AppConfigSchema.parse(config);
  const tmp = paths.config + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(validated, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(tmp, paths.config);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

export async function addConfiguredSource(
  paths: AppPaths,
  course: string,
  source: CourseSourceConfig
): Promise<AppConfig> {
  const config = await loadConfig(paths);
  const normalizedCourse = course.trim().toUpperCase();
  let entry = config.courses.find((item) => item.course.toUpperCase() === normalizedCourse);
  if (!entry) {
    entry = { course: normalizedCourse, sources: [] };
    config.courses.push(entry);
  }
  if (!entry.sources.some((item) => item.root === source.root)) entry.sources.push(CourseSourceSchema.parse(source));
  await saveConfig(paths, config);
  return config;
}
