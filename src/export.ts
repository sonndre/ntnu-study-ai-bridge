import path from "node:path";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, realpath, writeFile } from "node:fs/promises";
import { ZipArchive } from "archiver";
import type { StudyDatabase } from "./database.js";
import type { AppPaths } from "./paths.js";
import type { CourseRecord, DocumentRecord } from "./types.js";
import { selector } from "./courses.js";
import { sanitizeFilename } from "./utils.js";
import { generateDeadlineCalendar } from "./calendar.js";

function frontmatter(course: CourseRecord, document: DocumentRecord): string {
  return [
    "---",
    `course_code: ${JSON.stringify(course.code)}`,
    `source_type: ${JSON.stringify(document.kind)}`,
    `authority: ${JSON.stringify(document.authority)}`,
    `title: ${JSON.stringify(document.title)}`,
    `source_url: ${JSON.stringify(document.url)}`,
    `retrieved_at: ${JSON.stringify(document.retrievedAt)}`,
    "---",
    ""
  ].join("\n");
}

function category(document: DocumentRecord): string {
  if (document.kind === "canvas_page") return "canvas-pages";
  if (document.kind === "ntnu_wiki") return "wiki";
  if (document.kind === "ntnu_course_site") return "web-pages";
  if (document.kind.includes("file")) return "extracted";
  if (document.kind === "canvas_assignment") return "assignments";
  if (document.kind === "canvas_announcement") return "announcements";
  if (document.kind === "canvas_discussion") return "discussions";
  return "documents";
}

async function zipDirectory(directory: string, filename: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(filename, { flags: "wx" });
    const archive = new ZipArchive({ zlib: { level: 9 } });
    output.on("close", resolve);
    output.on("error", reject);
    archive.on("warning", (error: Error & { code?: string }) => (error.code === "ENOENT" ? undefined : reject(error)));
    archive.on("error", reject);
    archive.pipe(output);
    archive.directory(directory, false);
    void archive.finalize();
  });
}

export async function exportKnowledgeBase(
  database: StudyDatabase,
  paths: AppPaths,
  options: { course?: string; all?: boolean; zip?: boolean; output?: string }
): Promise<{ directory: string; zip?: string; courses: number; documents: number }> {
  const selected = options.course ? [database.findCourse(options.course)].filter(Boolean) as CourseRecord[] : database.listCourses(Boolean(options.all));
  if (!selected.length) throw new Error(options.course ? `Course not found: ${options.course}` : "No courses are available to export");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const directory = path.resolve(options.output ?? path.join(paths.exports, `NTNU-Study-Export-${timestamp}`));
  // A ZIP must never collect unrelated files already in the output directory.
  await mkdir(path.dirname(directory), { recursive: true });
  await mkdir(directory);
  await mkdir(path.join(directory, "courses"));
  const index: string[] = ["# NTNU Study Export", "", `Generated: ${new Date().toISOString()}`, "", "## Courses", ""];
  let documents = 0;
  for (const course of selected) {
    const courseDirectory = path.join(directory, "courses", course.id + "-" + sanitizeFilename(`${course.code}-${course.name}`, "course"));
    await mkdir(courseDirectory, { recursive: true });
    index.push(`- ${course.code} — ${course.name}`);
    const overview = [
      `# ${course.code} — ${course.name}`,
      "",
      `- Term: ${course.term ?? "Unknown"}`,
      `- Canvas: ${course.canvasUrl ?? "Not linked"}`,
      "",
      "## Sources",
      "",
      ...database.listSources(course.id).map((source) => `- ${source.type}: ${source.rootUrl}`)
    ];
    await writeFile(path.join(courseDirectory, "overview.md"), `${overview.join("\n")}\n`, "utf8");
    for (const document of database.listDocuments(course.id)) {
      const documentDirectory = path.join(courseDirectory, category(document));
      await mkdir(documentDirectory, { recursive: true });
      const filename = sanitizeFilename(document.title + "-" + sanitizeFilename(document.id.slice(-8)) + ".md");
      await writeFile(path.join(documentDirectory, filename), `${frontmatter(course, document)}${document.content.trim()}\n`, "utf8");
      documents += 1;
    }
    const fileRows = database.raw.prepare("SELECT id,name,local_path FROM files WHERE course_id=? AND local_path IS NOT NULL ORDER BY name").all(course.id) as Array<Record<string, unknown>>;
    if (fileRows.length) {
      const filesDirectory = path.join(courseDirectory, "files");
      await mkdir(filesDirectory, { recursive: true });
      for (const file of fileRows) {
        try {
          const original = await realpath(String(file.local_path));
          if (!original.startsWith(await realpath(paths.courses) + path.sep)) continue;
          const name = sanitizeFilename(String(file.id).slice(-8)) + "-" + sanitizeFilename(String(file.name));
          await copyFile(original, path.join(filesDirectory, name));
        } catch {
          // Keep the Markdown/extracted representation even when a local original was moved.
        }
      }
    }
  }
  await writeFile(path.join(directory, "index.md"), `${index.join("\n")}\n`, "utf8");
  const coursePlaceholders = selected.map(() => "?").join(",");
  const deadlineRows = database.raw.prepare(`
    SELECT c.code,d.title,d.due_at,d.date_text,d.source_type,d.confidence,d.url FROM visible_deadlines d JOIN courses c ON c.id=d.course_id
    WHERE d.course_id IN (${coursePlaceholders}) ORDER BY d.due_at
  `).all(...selected.map((course) => course.id)) as Array<Record<string, unknown>>;
  await writeFile(path.join(directory, "deadlines.md"), `# Deadlines\n\n${deadlineRows.map((row) => `- ${row.due_at ?? row.date_text ?? "Date unknown"} — ${row.code}: ${row.title} (${row.source_type}, ${row.confidence})${row.url ? ` — ${row.url}` : ""}`).join("\n")}\n`, "utf8");
  const calendar = generateDeadlineCalendar(database, selected.map(selector));
  await writeFile(path.join(directory, "deadlines.ics"), calendar.content, "utf8");
  const changes = database.raw.prepare(`SELECT c.code,ch.detected_at,ch.change_type,ch.title FROM changes ch JOIN courses c ON c.id=ch.course_id WHERE ch.course_id IN (${coursePlaceholders}) ORDER BY ch.detected_at DESC LIMIT 500`).all(...selected.map(c => c.id)) as Array<Record<string, unknown>>;
  await writeFile(path.join(directory, "recent-changes.md"), `# Recent changes\n\n${changes.map((row) => `- ${row.detected_at} — ${row.code}: ${row.change_type} — ${row.title}`).join("\n")}\n`, "utf8");
  if (options.zip) {
    const zipFilename = `${directory}.zip`;
    await zipDirectory(directory, zipFilename);
    return { directory, zip: zipFilename, courses: selected.length, documents };
  }
  return { directory, courses: selected.length, documents };
}
