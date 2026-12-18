import type { Logger } from "pino";
import { loadConfig } from "./config.js";
import { StudyDatabase } from "./database.js";
import { createLogger } from "./logger.js";
import { appPaths, ensureAppDirectories, type AppPaths } from "./paths.js";
import { StudyService } from "./service.js";
import { windowsDailyTaskStatus } from "./daily.js";

export interface StudyApp {
  paths: AppPaths;
  database: StudyDatabase;
  logger: Logger;
  service: StudyService;
  close(): void;
}

export async function openStudyApp(options: { home?: string; quiet?: boolean } = {}): Promise<StudyApp> {
  const paths = appPaths(options.home);
  await ensureAppDirectories(paths);
  const logger = createLogger(paths, options.quiet ?? false);
  const config = await loadConfig(paths);
  const database = new StudyDatabase(paths.database);
  const service = new StudyService(database, config, paths, logger);
  return {
    paths,
    database,
    logger,
    service,
    close() {
      database.close();
      logger.flush();
    }
  };
}

export function startAutomaticSync(app: StudyApp): () => void {
  void windowsDailyTaskStatus().catch(() => undefined);
  void app.database.healthStatus().catch(() => undefined);
  try {
    const result = app.service.startDailyLaunchSync();
    app.logger.debug(result, "first-Claude-launch daily synchronization check");
  } catch (error) {
    app.logger.error({ error: error instanceof Error ? error.message : String(error) }, "daily launch check failed");
  }
  if (!app.service.config.automaticSync) return () => undefined;
  let synchronizing = false;
  const timer = setInterval(() => {
    if (synchronizing) return;
    synchronizing = true;
    app.service.dailySync()
      .catch((error) => app.logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        "automatic sync failed",
      ))
      .finally(() => { synchronizing = false; });
  }, app.service.config.syncIntervalMinutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
