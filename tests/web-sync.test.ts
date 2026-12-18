import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.js";
import { StudyDatabase } from "../src/database.js";
import { appPaths } from "../src/paths.js";
import type { CourseSyncSummary } from "../src/types.js";
import { WebsiteSyncEngine } from "../src/web/sync.js";

describe("website synchronization integrity", () => {
  let server: Server;
  let origin: string;
  let root: string;
  let pdfBytes: Uint8Array;
  let transient = false;
  let database: StudyDatabase | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ntnu-study-ai-web-sync-"));
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    pdf.addPage().drawText("Website PDF text", { x: 40, y: 700, font, size: 16 });
    pdfBytes = await pdf.save();
    transient = false;
    server = createServer((request, response) => {
      const pathname = new URL(request.url!, "http://localhost").pathname;
      if (pathname === "/robots.txt") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("User-agent: *\nAllow: /");
      } else if (pathname === "/course/lecture.pdf") {
        response.writeHead(200, { "content-type": "application/pdf", "content-length": String(pdfBytes.byteLength), "last-modified": "Wed, 26 Aug 2026 07:30:00 GMT" });
        response.end(Buffer.from(pdfBytes));
      } else if (transient) {
        response.writeHead(200, { "content-type": "text/html" });
        response.end('<title>Redirecting…</title><meta http-equiv="refresh" content="0;url=/course/start"><p>Redirecting…</p>');
      } else {
        response.writeHead(200, { "content-type": "text/html", "last-modified": "Wed, 26 Aug 2026 07:30:00 GMT" });
        response.end('<html><head><title>Exercises | Course</title></head><body><main><h1>Exercises</h1><table><tr><th>Øving</th><th>Leveringsfrist</th></tr><tr><td>1</td><td>10.09. 16:00</td></tr></table><a href="/course/lecture.pdf">Lecture</a></main></body></html>');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  });

  afterEach(async () => {
    database?.close();
    database = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  it("keeps real deadlines on a transient page and persists PDF size and timestamps", async () => {
    const paths = appPaths(root);
    database = new StudyDatabase(paths.database);
    const course = database.upsertCourse({ canvasId: "1", code: "ZZZ1000", name: "Synthetic", state: "current", canvasUrl: `${origin}/course/start` });
    const source = database.upsertSource({ courseId: course.id, type: "ntnu_course_site", authority: "official_course_material", title: "Course site", rootUrl: `${origin}/course/start`, canonicalUrl: `${origin}/course/start`, allowedHosts: ["127.0.0.1"], allowedPathPrefixes: ["/course/"], maxDepth: 1, maxPages: 10 });
    const engine = new WebsiteSyncEngine(database, DEFAULT_CONFIG, paths);
    const summary = (): CourseSyncSummary => ({ course: course.code, canvas: {}, websites: {}, changes: { added: 0, updated: 0, removed: 0 }, warnings: [] });
    const firstRun = database.startSync({ test: 1 });
    await engine.syncSource(course, source, firstRun, true, summary());
    database.finishSync(firstRun, "completed");
    const file = database.raw.prepare("SELECT size FROM files WHERE course_id=?").get(course.id) as Record<string, unknown>;
    const page = database.listDocuments(course.id, "ntnu_course_site")[0]!;
    expect(Number(file.size)).toBe(pdfBytes.byteLength);
    expect(page.sourceUpdatedAt).toBe("2026-08-26T07:30:00.000Z");
    expect(database.raw.prepare("SELECT COUNT(*) AS count FROM deadlines WHERE course_id=?").get(course.id)).toEqual(expect.objectContaining({ count: 1 }));

    // A server may return 200 even to an unchanged conditional request. Force
    // local text re-extraction too: neither should look like a source-file edit.
    database.raw.prepare("UPDATE files SET metadata_json='{}'").run();
    database.raw.prepare("UPDATE documents SET content='Legacy extraction output',content_hash='legacy-extractor-hash' WHERE kind='website_file'").run();
    const repeatRun = database.startSync({ test: "identical bytes, extraction upgrade" });
    await engine.syncSource(course, source, repeatRun, true, summary());
    database.finishSync(repeatRun, "completed");
    expect(database.raw.prepare("SELECT COUNT(*) AS count FROM changes WHERE sync_run_id=?").get(repeatRun)).toMatchObject({ count: 0 });
    expect(database.listDocuments(course.id, "website_file")[0]?.content).toContain("Website PDF text");

    transient = true;
    const secondRun = database.startSync({ test: 2 });
    await engine.syncSource(course, source, secondRun, true, summary());
    database.finishSync(secondRun, "completed");
    expect(database.raw.prepare("SELECT COUNT(*) AS count FROM deadlines WHERE course_id=?").get(course.id)).toEqual(expect.objectContaining({ count: 1 }));
    expect(database.raw.prepare("SELECT COUNT(*) AS count FROM changes WHERE entity_type='deadline' AND change_type='removed_or_inaccessible'").get()).toEqual(expect.objectContaining({ count: 0 }));
  });
});
