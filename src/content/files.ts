import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";
import JSZip from "jszip";
import type { FileExtraction } from "../types.js";

const nodeRequire = createRequire(import.meta.url);
const MIB = 1024 * 1024;
const MAX_XML_BYTES = 16 * MIB;
const MAX_ARCHIVE_BYTES = 100 * MIB;
export const MAX_PARSER_BYTES = 128 * MIB;
export const FILE_EXTRACTION_VERSION = 2;
export function fileExtractionVersion(filename: string): number {
  return /\.ipynb$/i.test(filename) ? 3 : FILE_EXTRACTION_VERSION;
}

type PdfWorkerModule = { WorkerMessageHandler?: unknown };
let pdfWorkerModule: Promise<PdfWorkerModule> | undefined;

export function ensurePdfDomMatrix(): void {
  const runtime = globalThis as unknown as Record<string, unknown>;
  if (typeof runtime.DOMMatrix === "function") return;
  const geometry = nodeRequire("@napi-rs/canvas/geometry.js") as { DOMMatrix?: unknown; DOMPoint?: unknown; DOMRect?: unknown };
  if (typeof geometry.DOMMatrix !== "function") throw new Error("The PDF DOMMatrix polyfill is unavailable");
  runtime.DOMMatrix = geometry.DOMMatrix;
  if (typeof runtime.DOMPoint !== "function" && typeof geometry.DOMPoint === "function") runtime.DOMPoint = geometry.DOMPoint;
  if (typeof runtime.DOMRect !== "function" && typeof geometry.DOMRect === "function") runtime.DOMRect = geometry.DOMRect;
}

/**
 * PDF.js mistakes Claude's Electron utility process for a browser-like runtime.
 * In that environment its Node fallback is not enabled and it tries to create a
 * web worker without a configured workerSrc. Load the packaged worker module
 * ourselves and expose its message handler so PDF.js uses the safe in-process
 * worker in Node, Electron, Claude Chat, Cowork, and Code alike.
 */
export async function ensurePdfWorker(): Promise<string> {
  ensurePdfDomMatrix();
  const runtime = globalThis as unknown as Record<string, unknown>;
  const workerPath = nodeRequire.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const workerUrl = pathToFileURL(workerPath).href;
  pdfWorkerModule ??= import(workerUrl) as Promise<PdfWorkerModule>;
  const worker = await pdfWorkerModule;
  if (!worker.WorkerMessageHandler) throw new Error("The packaged PDF.js worker is unavailable");
  runtime.pdfjsWorker = { WorkerMessageHandler: worker.WorkerMessageHandler };
  return workerUrl;
}

function decodeXml(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&")
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(Number.parseInt(code, 16)));
}

function xmlText(xml: string, tagPattern = "(?:a:t|w:t|t)", preserveWhitespace = false): string[] {
  const expression = new RegExp(`<${tagPattern}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:${tagPattern})>`, "gi");
  return [...xml.matchAll(expression)]
    .map((match) => decodeXml(match[1]!.replace(/<[^>]+>/g, "")))
    .map((value) => preserveWhitespace ? value : value.trim())
    .filter((value) => Boolean(value.trim()));
}

function sortNumbered(names: string[]): string[] {
  return names.sort((a, b) => {
    const left = Number(a.match(/(\d+)(?=\.xml$)/)?.[1] ?? 0);
    const right = Number(b.match(/(\d+)(?=\.xml$)/)?.[1] ?? 0);
    return left - right;
  });
}

async function extractPdf(data: Uint8Array): Promise<FileExtraction> {
  const workerUrl = await ensurePdfWorker();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const task = pdfjs.getDocument({ data });
  try {
    const document = await task.promise;
    if (document.numPages > 5_000) throw new Error("PDF page count exceeds the extraction limit");
    let textLength = 0;
    const units: FileExtraction["units"] = [];
    for (let index = 1; index <= document.numPages; index += 1) {
      const page = await document.getPage(index);
      const textContent = await page.getTextContent();
      const lines: string[] = [];
      let current = "";
      let lastY: number | null = null;
      for (const item of textContent.items) {
        if (!("str" in item)) continue;
        textLength += item.str.length + 1;
        if (textLength > MAX_XML_BYTES) throw new Error("PDF text exceeds the extraction limit");
        const y = "transform" in item ? Number(item.transform[5]) : null;
        if (lastY !== null && y !== null && Math.abs(lastY - y) > 3 && current.trim()) {
          lines.push(current.trim());
          current = "";
        }
        current += `${current ? " " : ""}${item.str}`;
        if (y !== null) lastY = y;
      }
      if (current.trim()) lines.push(current.trim());
      units.push({ number: index, label: `Page ${index}`, text: lines.join("\n") });
      page.cleanup();
    }
    const text = units.map((unit) => `## ${unit.label}\n\n${unit.text || "[No extractable text]"}`).join("\n\n");
    const hasText = units.some((unit) => unit.text.trim().length > 0);
    return {
      text,
      unit: "page",
      units,
      metadata: { pages: document.numPages },
      unreadableReason: hasText ? null : "PDF contains no extractable text; it may be scanned"
    };
  } finally {
    await task.destroy();
  }
}

// JSZip 3 loads the directory without inflating entries when checkCRC32 is off.
// Its compressed metadata is internal. Isolate that version-specific access
// here and refuse unsupported entries rather than falling back to .async().
interface ZipData {
  compressedContent: Uint8Array;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  compression: { magic: string };
}

async function officeXml(data: Uint8Array, wanted: RegExp): Promise<Map<string, string>> {
  if (data.byteLength > MAX_ARCHIVE_BYTES) throw new Error("Office archive exceeds 100 MiB");
  const zip = await JSZip.loadAsync(data, { checkCRC32: false, createFolders: false });
  const entries = Object.values(zip.files);
  if (entries.length > 10_000) throw new Error("Too many Office archive entries");
  let total = 0;
  const selected = new Map<string, ZipData>();
  for (const file of entries) {
    if (file.dir || !wanted.test(file.name)) continue;
    if (!isSafeArchiveMember(file.unsafeOriginalName ?? file.name)) throw new Error("Unsafe Office member path");
    const info = (file as JSZip.JSZipObject & { _data?: ZipData })._data;
    if (!info || !(info.compressedContent instanceof Uint8Array) || info.compressedSize !== info.compressedContent.byteLength ||
        !Number.isSafeInteger(info.uncompressedSize) || info.uncompressedSize <= 0 || !Number.isInteger(info.crc32)) {
      throw new Error("Invalid or unsupported Office archive entry");
    }
    total += info.uncompressedSize;
    if (info.uncompressedSize > MAX_XML_BYTES || total > 48 * MIB) throw new Error("Office XML exceeds extraction size limit");
    selected.set(file.name, info);
  }
  // Never decompress embedded media, macros or unrelated members. A forged
  // declared size cannot expand beyond the native inflater's output cap.
  const xml = new Map<string, string>();
  for (const [name, info] of selected) {
    if (!["\x00\x00", "\x08\x00"].includes(info.compression.magic)) throw new Error("Unsupported ZIP compression");
    const bytes = info.compression.magic === "\x08\x00"
      ? inflateRawSync(info.compressedContent, { maxOutputLength: info.uncompressedSize })
      : info.compressedContent;
    if (bytes.byteLength !== info.uncompressedSize || crc32(bytes) !== (info.crc32 >>> 0)) {
      throw new Error("Office XML size or CRC mismatch");
    }
    xml.set(name, new TextDecoder().decode(bytes));
  }
  return xml;
}

async function extractDocx(data: Uint8Array): Promise<FileExtraction> {
  const xml = (await officeXml(data, /^word\/document\.xml$/)).get("word/document.xml");
  if (!xml) throw new Error("DOCX is missing word/document.xml");
  const paragraphs: string[] = [];
  for (const paragraph of xml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/gi)) {
    const fragment = paragraph[1]!;
    const style = fragment.match(/<w:pStyle[^>]*w:val=["']([^"']+)/i)?.[1] ?? "";
    // xml:space="preserve" and run-boundary whitespace are significant in
    // WordprocessingML. Trimming every w:t node merges words across formatting
    // runs (for example "project" + "manager" -> "projectmanager").
    const text = xmlText(fragment, "w:t", true).join("").trim();
    if (!text) continue;
    const heading = style.match(/(?:heading|overskrift|rubrik)\s*(\d+)/i);
    const prefix = heading ? `${"#".repeat(Math.min(Number(heading[1]), 6))} ` : "";
    paragraphs.push(`${prefix}${text}`);
  }
  const text = paragraphs.join("\n\n");
  return {
    text,
    unit: "document",
    units: [{ number: 1, label: "Document", text }],
    metadata: { paragraphs: paragraphs.length },
    unreadableReason: text ? null : "DOCX contains no extractable text"
  };
}

async function extractPptx(data: Uint8Array): Promise<FileExtraction> {
  const parts = await officeXml(data, /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/i);
  const slideNames = sortNumbered([...parts.keys()].filter((name) => /^ppt\/slides\//i.test(name)));
  const units: FileExtraction["units"] = [];
  for (let index = 0; index < slideNames.length; index += 1) {
    const slideName = slideNames[index]!;
    const slide = parts.get(slideName)!;
    const slideNumber = index + 1;
    const fragments = xmlText(slide, "a:t");
    const notesName = `ppt/notesSlides/notesSlide${slideNumber}.xml`;
    const notes = xmlText(parts.get(notesName) ?? "", "a:t").join("\n");
    const body = `${fragments.join("\n")}${notes ? `\n\nSpeaker notes:\n${notes}` : ""}`.trim();
    units.push({ number: slideNumber, label: `Slide ${slideNumber}`, text: body });
  }
  const text = units.map((unit) => `## ${unit.label}\n\n${unit.text || "[No extractable text]"}`).join("\n\n");
  return {
    text,
    unit: "slide",
    units,
    metadata: { slides: units.length },
    unreadableReason: units.some((unit) => unit.text) ? null : "PPTX contains no extractable text"
  };
}

function parseSharedStrings(xml: string): string[] {
  return [...xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/gi)].map((match) => xmlText(match[1]!, "t").join(""));
}

async function extractXlsx(data: Uint8Array): Promise<FileExtraction> {
  const parts = await officeXml(data, /^xl\/(sharedStrings|workbook|worksheets\/sheet\d+)\.xml$/i);
  const shared = parseSharedStrings(parts.get("xl/sharedStrings.xml") ?? "");
  const workbook = parts.get("xl/workbook.xml") ?? "";
  const sheetTitles = [...workbook.matchAll(/<sheet\s[^>]*name=["']([^"']+)["']/gi)].map((match) => decodeXml(match[1]!));
  const sheetNames = sortNumbered([...parts.keys()].filter((name) => /^xl\/worksheets\//i.test(name)));
  let outputLength = 0;
  const units: FileExtraction["units"] = [];
  for (let index = 0; index < sheetNames.length; index += 1) {
    const xml = parts.get(sheetNames[index]!)!;
    const rows: string[] = [];
    for (const row of xml.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/gi)) {
      const cells: string[] = [];
      for (const cell of row[1]!.matchAll(/<c(\s[^>]*)?>([\s\S]*?)<\/c>/gi)) {
        const attributes = cell[1] ?? "";
        const body = cell[2]!;
        const reference = attributes.match(/\br=["']([^"']+)/i)?.[1] ?? "?";
        const type = attributes.match(/\bt=["']([^"']+)/i)?.[1] ?? "";
        const raw = body.match(/<v>([\s\S]*?)<\/v>/i)?.[1] ?? xmlText(body, "t").join("");
        const value = type === "s" ? shared[Number(raw)] ?? raw : decodeXml(raw);
        outputLength += reference.length + value.length + 5;
        if (outputLength > MAX_XML_BYTES) throw new Error("Expanded spreadsheet text exceeds extraction limit");
        if (value !== "") cells.push(`${reference}: ${value}`);
      }
      if (cells.length) rows.push(cells.join(" | "));
    }
    const title = sheetTitles[index] ?? `Sheet ${index + 1}`;
    units.push({ number: index + 1, label: `Sheet ${title}`, text: rows.join("\n") });
  }
  const text = units.map((unit) => `## ${unit.label}\n\n${unit.text || "[No populated cells]"}`).join("\n\n");
  return {
    text,
    unit: "sheet",
    units,
    metadata: { sheets: units.map((unit) => unit.label.replace(/^Sheet /, "")) },
    unreadableReason: units.some((unit) => unit.text) ? null : "XLSX contains no populated cells"
  };
}

export function isSafeArchiveMember(name: string): boolean {
  const normalized = name.replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/") || /[:\u0000-\u001F]/.test(normalized)) return false;
  return !normalized.split("/").some((part) => part === "..");
}

async function extractZipListing(data: Uint8Array): Promise<FileExtraction> {
  if (data.byteLength > MAX_ARCHIVE_BYTES) throw new Error("ZIP is too large to inspect safely");
  const zip = await JSZip.loadAsync(data, { checkCRC32: false, createFolders: false });
  const names = Object.values(zip.files).map(file => file.unsafeOriginalName ?? file.name);
  if (names.length > 10_000) throw new Error("ZIP contains too many entries to inspect safely");
  const unsafe = names.filter((name) => !isSafeArchiveMember(name));
  const safe = names.filter(isSafeArchiveMember);
  const text = `## Archive members\n\n${safe.map((name) => `- ${name}`).join("\n")}`;
  return {
    text,
    unit: "archive",
    units: [{ number: 1, label: "Archive members", text: safe.join("\n") }],
    metadata: { entries: safe.length, unsafeEntriesRejected: unsafe.length },
    unreadableReason: unsafe.length ? `${unsafe.length} unsafe archive member path(s) were ignored` : null
  };
}

function extractPlainText(data: Uint8Array): FileExtraction {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(data).replaceAll("\u0000", "");
  return { text, unit: "document", units: [{ number: 1, label: "Document", text }], metadata: {}, unreadableReason: text.trim() ? null : "File is empty" };
}

function notebookSource(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join("");
  return typeof value === "string" ? value : "";
}

function notebookOutput(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const output = value as Record<string, unknown>;
  if (output.output_type === "error") {
    const traceback = Array.isArray(output.traceback) ? output.traceback.map(String).join("\n") : "";
    return traceback || [output.ename, output.evalue].filter(Boolean).map(String).join(": ");
  }
  const direct = notebookSource(output.text);
  if (direct) return direct;
  const data = output.data && typeof output.data === "object" ? output.data as Record<string, unknown> : {};
  return notebookSource(data["text/plain"]);
}

function extractNotebook(data: Uint8Array): FileExtraction {
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(data).replace(/^\uFEFF/, "");
  const notebook = JSON.parse(raw) as Record<string, unknown>;
  if (!Array.isArray(notebook.cells)) throw new Error("Jupyter notebook is missing its cells array");
  const language = String((notebook.metadata as Record<string, unknown> | undefined)?.language_info && typeof (notebook.metadata as Record<string, unknown>).language_info === "object"
    ? ((notebook.metadata as Record<string, unknown>).language_info as Record<string, unknown>).name ?? "python"
    : "python").replace(/[^a-z0-9_+-]/gi, "") || "python";
  const units: FileExtraction["units"] = [];
  let markdownCells = 0;
  let codeCells = 0;
  for (const [index, value] of notebook.cells.entries()) {
    if (!value || typeof value !== "object") continue;
    const cell = value as Record<string, unknown>;
    const source = notebookSource(cell.source).trimEnd();
    if (cell.cell_type === "markdown") {
      markdownCells += 1;
      if (source.trim()) units.push({ number: index + 1, label: `Markdown cell ${index + 1}`, text: source });
      continue;
    }
    if (cell.cell_type !== "code") continue;
    codeCells += 1;
    const fence = source.includes("```") ? "````" : "```";
    const outputs = Array.isArray(cell.outputs) ? cell.outputs.map(notebookOutput).filter((text) => text.trim()).join("\n\n") : "";
    const rendered = `${fence}${language}\n${source}\n${fence}${outputs ? `\n\nOutput:\n\n${fence}text\n${outputs}\n${fence}` : ""}`;
    units.push({ number: index + 1, label: `Code cell ${index + 1}`, text: rendered });
  }
  const text = units.map((unit) => unit.text).join("\n\n").trim();
  return {
    text,
    unit: "document",
    units,
    metadata: { format: "jupyter-notebook", cells: notebook.cells.length, markdownCells, codeCells, language },
    unreadableReason: text ? null : "Jupyter notebook contains no readable Markdown or code cells"
  };
}

function cleanLegacyWordText(value: string): string {
  // word-extractor uses carriage returns, cell markers, vertical tabs and form
  // feeds for paragraph-like boundaries. Preserve those boundaries before
  // removing the remaining binary control characters.
  return value
    .replace(/[\r\u0007\u000B\u000C\u001E]/g, "\n")
    .replace(/[\u0000-\u0006\u0008-\u000A\u000E-\u001D\u001F]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/([.!?…])(?=[A-ZÆØÅ][a-zæøå])/g, "$1\n\n")
    .replace(/(?<=[\p{L}\p{N})])(?=(?:PS|P\.S\.|Prolog|Epilog):)/gu, "\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function extractLegacyDoc(data: Uint8Array): Promise<FileExtraction> {
  // word-extractor also accepts OOXML. Keep archives on the bounded path.
  if (data[0] !== 0xd0 || data[1] !== 0xcf) throw new Error("Expected a legacy Word binary document");
  const { default: WordExtractor } = await import("word-extractor");
  const document = await new WordExtractor().extract(Buffer.from(data));
  const rawSections: Array<[string, string]> = [
    ["", document.getBody()],
    ["Footnotes", document.getFootnotes()],
    ["Endnotes", document.getEndnotes()],
    ["Headers", document.getHeaders({ includeFooters: false })],
    ["Footers", document.getFooters()],
    ["Comments", document.getAnnotations()],
    ["Text boxes", document.getTextboxes()]
  ];
  const sections = rawSections.map(([heading, content]) => ({ heading, content: cleanLegacyWordText(content) })).filter((section) => section.content);
  const text = sections.map((section) => `${section.heading ? `## ${section.heading}\n\n` : ""}${section.content}`).join("\n\n");
  return {
    text,
    unit: "document",
    units: [{ number: 1, label: "Document", text }],
    metadata: { format: "legacy-doc", sections: sections.map((section) => section.heading || "Body") },
    unreadableReason: text ? null : "Legacy DOC contains no extractable text"
  };
}

export async function extractFileText(filename: string, data: Uint8Array, mimeType = ""): Promise<FileExtraction> {
  const extension = path.extname(filename).toLowerCase();
  try {
    if (data.byteLength > MAX_PARSER_BYTES) throw new Error("File exceeds parser size limit");
    if (extension === ".pdf" || mimeType === "application/pdf") return await extractPdf(data);
    if (extension === ".docx") return await extractDocx(data);
    if (extension === ".pptx") return await extractPptx(data);
    if (extension === ".xlsx") return await extractXlsx(data);
    if (extension === ".zip" || mimeType === "application/zip") return await extractZipListing(data);
    if (extension === ".ipynb" || /jupyter|ipynb/i.test(mimeType)) {
      if (data.byteLength > MAX_XML_BYTES) throw new Error("Notebook exceeds extraction limit");
      return extractNotebook(data);
    }
    if ([".txt", ".md", ".csv", ".tsv", ".json", ".xml", ".yaml", ".yml", ".tex", ".py", ".java", ".c", ".cpp", ".h", ".hpp", ".js", ".ts", ".css", ".html", ".htm"].includes(extension) || mimeType.startsWith("text/")) {
      if (data.byteLength > MAX_XML_BYTES) throw new Error("Text file exceeds extraction limit");
      return extractPlainText(data);
    }
    if (extension === ".doc") return await extractLegacyDoc(data);
    if ([".ppt", ".xls"].includes(extension)) {
      return { text: "", unit: "none", units: [], metadata: {}, unreadableReason: `Legacy ${extension.slice(1).toUpperCase()} extraction is not available; convert it to an Office Open XML format` };
    }
    return { text: "", unit: "none", units: [], metadata: {}, unreadableReason: "File type is stored but not text-extracted" };
  } catch (error) {
    return { text: "", unit: "none", units: [], metadata: {}, unreadableReason: `Extraction failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
