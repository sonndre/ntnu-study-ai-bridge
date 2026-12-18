#!/usr/bin/env node
import { version } from "./version.js";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { openStudyApp, startAutomaticSync, type StudyApp } from "./app.js";
import { serveStudyMcp } from "./mcp.js";
import { exportDeadlineCalendar } from "./calendar.js";
import { installWindowsDailyTask } from "./daily.js";

const program = new Command()
  .name("ntnu-study-ai")
  .description("Local read-only academic search engine over NTNU Canvas and official course websites")
  .version(version)
  .option("--home <directory>", "override the local application data directory")
  .option("--json", "print machine-readable JSON", false);

function output(value: unknown): void {
  if (typeof value === "string" && !program.opts().json) process.stdout.write(`${value}\n`);
  else process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function usingApp<T>(callback: (app: StudyApp) => Promise<T> | T, quiet = false): Promise<T> {
  const app = await openStudyApp({ home: program.opts().home as string | undefined, quiet });
  try {
    return await callback(app);
  } finally {
    app.close();
  }
}

program.command("login").description("Open a visible dedicated Chrome profile for manual NTNU FEIDE login").action(async () => {
  await usingApp(async ({ service }) => service.login());
  output("Canvas authentication confirmed. The dedicated browser session is ready for read-only sync.");
});

program.command("logout").description("Remove the dedicated application browser profile and its Canvas session").action(async () => {
  await usingApp(async ({ service }) => service.logout());
  output("The dedicated Canvas browser profile was removed.");
});

program.command("status").description("Check Canvas authentication, database health, synchronization, and index counts").option("--offline", "do not launch Chrome to verify the current session", false).action(async (options) => {
  output(await usingApp(async ({ service }) => service.status(!options.offline)));
});

program.command("courses").description("Read cached courses or check Canvas for new enrollments")
  .option("--include-previous", "show archived courses too", false)
  .option("--refresh", "refresh enrollment metadata and return all terms", false)
  .action(async (options) => {
    if (!options.refresh) return output(await usingApp(({ service }) => service.listCourses(options.includePrevious)));
    const result = await usingApp(({ service }) => service.refreshCourses());
    output(result);
    if (!result.refreshed) process.exitCode = 1;
  });

program.command("sources").description("List Canvas and attached website sources").option("--course <course>", "code, name, CODE @ TERM or listed selector").action(async (options) => {
  output(await usingApp(({ service }) => service.listSources(options.course)));
});

const source = program.command("source").description("Manage explicit course website sources");
source.command("suggest")
  .description("Show cached links and optionally check the public NTNU catalogue")
  .requiredOption("--course <course>", "code, name or selector")
  .option("--check-catalogue", "request the public page for this code", false)
  .action(async options => output(await usingApp(({ service }) => service.suggestSources(options.course, options.checkCatalogue))));

source.command("add")
  .description("Confirm and attach an allowlisted NTNU website to a course")
  .requiredOption("--course <course>", "code, name, CODE @ TERM or listed selector")
  .argument("<url>", "course website or Math Wiki root URL")
  .action(async (url, options) => {
    output(await usingApp(({ service }) => service.addSource(options.course, url)));
  });

program.command("sync").description("Synchronize Canvas plus associated official course websites using read-only requests")
  .option("--course <course...>", "code, name, CODE @ TERM or listed selector")
  .option("--no-download-files", "do not download course files")
  .option("--no-crawl-websites", "synchronize Canvas only")
  .action(async (options) => {
    output(await usingApp(({ service }) => service.sync({ courses: options.course, downloadFiles: options.downloadFiles === false ? false : undefined, crawlWebsites: options.crawlWebsites === false ? false : undefined })));
  });

program.command("search").description("Search all locally indexed study material")
  .argument("<query>", "FTS search query")
  .option("--course <course...>", "code, name, CODE @ TERM or listed selector")
  .option("--source-type <type...>", "filter by source type")
  .option("--limit <count>", "maximum results", "10")
  .action(async (query, options) => {
    output(await usingApp(({ service }) => service.search(query, { courses: options.course, sourceTypes: options.sourceType, limit: Number(options.limit) })));
  });

program.command("deadlines").description("List upcoming authoritative and informational deadlines")
  .option("--course <course...>", "code, name, CODE @ TERM or listed selector")
  .option("--start <date>", "ISO date or relative date")
  .option("--end <date>", "ISO date or relative date")
  .action(async (options) => {
    output(await usingApp(({ service }) => service.upcomingDeadlines({ courses: options.course, start: options.start, end: options.end })));
  });

program.command("schedule").description("List structured weekly teaching schedule entries")
  .option("--course <course...>", "code, name, CODE @ TERM or listed selector")
  .option("--start <date>", "ISO date or relative date")
  .option("--end <date>", "ISO date or relative date")
  .action(async (options) => {
    output(await usingApp(({ service }) => service.schedule({ courses: options.course, start: options.start, end: options.end })));
  });

program.command("calendar").description("Export authoritative and informational deadlines as an ICS calendar")
  .option("--course <course...>", "code, name, CODE @ TERM or listed selector")
  .option("--output <file>", "ICS output file")
  .action(async (options) => {
    output(await usingApp(({ database, paths }) => exportDeadlineCalendar(database, paths, { courses: options.course, output: options.output })));
  });

program.command("changes").description("Show recent Canvas and course website changes")
  .requiredOption("--since <date>", "ISO timestamp or relative date such as '3 days ago'")
  .option("--course <course...>", "code, name, CODE @ TERM or listed selector")
  .action(async (options) => {
    output(await usingApp(({ service }) => service.recentChanges(options.since, options.course)));
  });

program.command("daily").description("Synchronize, write a daily change report, and optionally show a Windows notification")
  .option("--course <course...>", "code, name, CODE @ TERM or listed selector")
  .option("--notify", "show a Windows notification when changes or warnings are found", false)
  .action(async (options) => {
    output(await usingApp(({ service }) => service.dailySync({ courses: options.course, notify: options.notify })));
  });

program.command("install-daily-sync").description("Install a Windows Task Scheduler job for morning synchronization")
  .option("--time <HH:mm>", "daily local time", "07:00")
  .action(async (options) => {
    output(await installWindowsDailyTask({ cliPath: fileURLToPath(import.meta.url), home: program.opts().home as string | undefined, time: options.time }));
  });

program.command("export").description("Export selected courses to an AI-readable folder and optionally ZIP it")
  .option("--course <course>", "one code, name, CODE @ TERM or listed selector")
  .option("--all", "include previous courses", false)
  .option("--zip", "also create a ZIP archive", false)
  .option("--output <directory>", "output directory")
  .action(async (options) => {
    const { exportKnowledgeBase } = await import("./export.js");
    output(await usingApp(({ database, paths }) => exportKnowledgeBase(database, paths, options)));
  });

program.command("mcp").description("Start the local standards-compliant MCP server over stdio").action(async () => {
  const app = await openStudyApp({ home: program.opts().home as string | undefined, quiet: true });
  let stopAutomaticSync: () => void = () => undefined;
  let monitoringStarted = false;
  serveStudyMcp(app, () => {
    if (monitoringStarted) return;
    monitoringStarted = true;
    stopAutomaticSync = startAutomaticSync(app);
  });
  const close = () => {
    stopAutomaticSync();
    app.close();
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  process.stdin.once("end", close);
});

program.exitOverride();
try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof Error && 'exitCode' in error && error.exitCode === 0) process.exit(0);
  const message = error instanceof Error ? error.message : String(error);
  if (!message.startsWith("(outputHelp)")) process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
}
