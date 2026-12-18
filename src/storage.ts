import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import type { AppPaths } from "./paths.js";
import type { ChunkInput, CourseRecord, DocumentInput, DocumentRecord } from "./types.js";
import type { StudyDatabase } from "./database.js";
import { sanitizeFilename, stableId } from "./utils.js";

function yamlValue(value: string | null | undefined): string {
  return value == null ? "null" : JSON.stringify(value);
}

function courseFolder(course: CourseRecord): string {
  const title = sanitizeFilename(course.code + "-" + course.name, "course");
  return sanitizeFilename((course.canvasId ?? "local-" + course.id) + "-" + title);
}

function inside(root: string, relative: string): string {
  const full = path.resolve(root, relative);
  if (!full.startsWith(path.resolve(root) + path.sep) || path.isAbsolute(relative)) {
    throw new Error("Refusing a document path outside the course directory");
  }
  return full;
}

export class LocalDocumentStore {
  constructor(private readonly paths: AppPaths, private readonly database: StudyDatabase) {}

  courseDirectory(course: CourseRecord): string {
    return path.join(this.paths.courses, courseFolder(course));
  }

  async saveDocument(
    course: CourseRecord,
    input: DocumentInput,
    chunks: ChunkInput[],
    options: { relativePath?: string; rawHtml?: string; syncRunId?: string; recordChanges?: boolean } = {}
  ): Promise<{ record: DocumentRecord; change: "added" | "updated" | "unchanged" }> {
    const id = input.id ?? stableId("doc", input.sourceId, input.externalId);
    const relative = options.relativePath ?? path.join("documents", `${sanitizeFilename(input.title)}-${id.slice(-8)}.md`);
    const markdownPath = inside(this.courseDirectory(course), relative);
    const rawHtmlPath = options.rawHtml === undefined ? null : inside(path.join(this.courseDirectory(course), "raw"), `${id}.html.txt`);
    await mkdir(path.dirname(markdownPath), { recursive: true });
    if (rawHtmlPath) {
      await mkdir(path.dirname(rawHtmlPath), { recursive: true });
      await writeFile(rawHtmlPath, options.rawHtml!, "utf8");
    }
    const frontmatter = [
      "---",
      `course_code: ${yamlValue(course.code)}`,
      `source_type: ${yamlValue(String(input.kind))}`,
      `title: ${yamlValue(input.title)}`,
      `source_url: ${yamlValue(input.url)}`,
      `retrieved_at: ${yamlValue(input.retrievedAt ?? new Date().toISOString())}`,
      `content_updated_at: ${yamlValue(input.sourceUpdatedAt)}`,
      "---",
      ""
    ].join("\n");
    await writeFile(markdownPath, `${frontmatter}${input.content.trim()}\n`, "utf8");
    return this.database.upsertDocument(
      { ...input, id, localPath: input.localPath ?? markdownPath, rawHtmlPath: rawHtmlPath ?? input.rawHtmlPath },
      chunks,
      options.syncRunId,
      options.recordChanges ?? true
    );
  }
}
