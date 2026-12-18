import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import JSZip from "jszip";
import { ensurePdfDomMatrix, ensurePdfWorker, extractFileText, isSafeArchiveMember } from "../src/content/files.js";

describe("local document extraction", () => {
  it("installs a pure JavaScript DOMMatrix before PDF.js runs in an Electron utility process", () => {
    const runtime = globalThis as unknown as Record<string, unknown>;
    const original = runtime.DOMMatrix;
    try {
      delete runtime.DOMMatrix;
      ensurePdfDomMatrix();
      expect(typeof runtime.DOMMatrix).toBe("function");
      const matrix = new (runtime.DOMMatrix as new () => { scaleSelf(x: number, y: number): { a: number; d: number } })();
      expect(matrix.scaleSelf(2, 3)).toEqual(expect.objectContaining({ a: 2, d: 3 }));
    } finally {
      if (original === undefined) delete runtime.DOMMatrix;
      else runtime.DOMMatrix = original;
    }
  });

  it("extracts PDF text with real page numbers", async () => {
    const workerUrl = await ensurePdfWorker();
    expect(workerUrl).toMatch(/^file:/);
    expect((globalThis as unknown as { pdfjsWorker?: { WorkerMessageHandler?: unknown } }).pdfjsWorker?.WorkerMessageHandler).toBeTruthy();
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const first = pdf.addPage();
    first.drawText("Dijkstra page one", { x: 40, y: 700, font, size: 16 });
    const second = pdf.addPage();
    second.drawText("Eigenvalues page two", { x: 40, y: 700, font, size: 16 });
    const result = await extractFileText("lecture.pdf", await pdf.save(), "application/pdf");
    expect(result.text).toContain("## Page 1");
    expect(result.text).toContain("Dijkstra page one");
    expect(result.text).toContain("## Page 2");
    expect(result.metadata.pages).toBe(2);
  });

  it("extracts PPTX text per slide including notes when present", async () => {
    const zip = new JSZip();
    zip.file("ppt/slides/slide1.xml", '<p:sld xmlns:p="p" xmlns:a="a"><a:t>Graph algorithms</a:t></p:sld>');
    zip.file("ppt/slides/slide2.xml", '<p:sld xmlns:p="p" xmlns:a="a"><a:t>Shortest paths</a:t></p:sld>');
    zip.file("ppt/notesSlides/notesSlide2.xml", '<p:notes xmlns:p="p" xmlns:a="a"><a:t>Remember relaxation</a:t></p:notes>');
    const result = await extractFileText("lecture.pptx", await zip.generateAsync({ type: "uint8array" }), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
    expect(result.text).toContain("## Slide 1");
    expect(result.text).toContain("Shortest paths");
    expect(result.text).toContain("Remember relaxation");
  });

  it("extracts DOCX headings and paragraphs", async () => {
    const zip = new JSZip();
    zip.file("word/document.xml", '<w:document xmlns:w="w"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Exam</w:t></w:r></w:p><w:p><w:r><w:t>Read chapters 1-5.</w:t></w:r></w:p></w:body></w:document>');
    const result = await extractFileText("notes.docx", await zip.generateAsync({ type: "uint8array" }));
    expect(result.text).toContain("# Exam");
    expect(result.text).toContain("chapters 1-5");
  });

  it("recognizes localized DOCX heading styles", async () => {
    const zip = new JSZip();
    zip.file("word/document.xml", '<w:document xmlns:w="w"><w:body><w:p><w:pPr><w:pStyle w:val="Overskrift2"/></w:pPr><w:r><w:t>Obligatoriske aktiviteter</w:t></w:r></w:p></w:body></w:document>');
    const result = await extractFileText("norsk.docx", await zip.generateAsync({ type: "uint8array" }));
    expect(result.text).toContain("## Obligatoriske aktiviteter");
  });

  it("renders Jupyter notebooks as Markdown and code without JSON scaffolding", async () => {
    const notebook = new TextEncoder().encode(JSON.stringify({
      cells: [
        { cell_type: "markdown", metadata: { hidden: false }, source: ["# SVD\n", "Explanation"] },
        { cell_type: "code", execution_count: 42, metadata: {}, source: ["import numpy as np\n", "np.eye(2)"], outputs: [{ output_type: "execute_result", data: { "text/plain": ["array([[1., 0.],\n", "       [0., 1.]])"] } }] }
      ],
      metadata: { language_info: { name: "python" } }, nbformat: 4, nbformat_minor: 5
    }));
    const result = await extractFileText("svd.ipynb", notebook, "application/x-ipynb+json");
    expect(result.text).toContain("# SVD");
    expect(result.text).toContain("```python");
    expect(result.text).toContain("np.eye(2)");
    expect(result.text).not.toContain("execution_count");
    expect(result.metadata).toEqual(expect.objectContaining({ format: "jupyter-notebook", cells: 2 }));
  });

  it("prevents ZIP path traversal and only indexes member names", async () => {
    expect(isSafeArchiveMember("notes/week1.txt")).toBe(true);
    expect(isSafeArchiveMember("../secret.txt")).toBe(false);
    expect(isSafeArchiveMember("C:/secret.txt")).toBe(false);
    const zip = new JSZip();
    zip.file("safe/data.csv", "a,b\n1,2");
    zip.file("../unsafe.txt", "synthetic", { createFolders: false });
    const result = await extractFileText("starter.zip", await zip.generateAsync({ type: "uint8array" }), "application/zip");
    expect(result.text).toContain("safe/data.csv");
    expect(result.text).not.toContain("a,b");
    expect(result.text).not.toContain("unsafe.txt");
    expect(result.metadata.unsafeEntriesRejected).toBe(1);
  });

  it("extracts deflated XLSX cells using shared strings", async () => {
    const zip = new JSZip();
    zip.file("xl/sharedStrings.xml", "<si><t>Synthetic value</t></si>");
    zip.file("xl/workbook.xml", '<sheet name="Synthetic"/>');
    zip.file("xl/worksheets/sheet1.xml", '<row><c r="A1" t="s"><v>0</v></c></row>');
    const result = await extractFileText("demo.xlsx", await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" }));
    expect(result.text).toContain("A1: Synthetic value");
    expect(result.metadata.sheets).toEqual(["Synthetic"]);
  });

  it("checks archive metadata before inflation and enforces the declared size during inflation", async () => {
    const zip = new JSZip();
    zip.file("word/document.xml", "<w:p><w:t>Demo</w:t></w:p>", { createFolders: false });
    const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    const directory = bytes.indexOf("PK\x01\x02");
    expect(directory).toBeGreaterThan(0);
    const oversized = Buffer.from(bytes);
    oversized.writeUInt32LE(17 * 1024 * 1024, directory + 24);
    expect((await extractFileText("demo.docx", oversized)).unreadableReason).toContain("size limit");
    const truncated = Buffer.from(bytes);
    truncated.writeUInt32LE(5, directory + 24);
    expect((await extractFileText("demo.docx", truncated)).unreadableReason).toContain("Extraction failed");
    const wrongChecksum = Buffer.from(bytes);
    wrongChecksum.writeUInt32LE(0, directory + 16);
    expect((await extractFileText("demo.docx", wrongChecksum)).unreadableReason).toContain("CRC mismatch");
    expect((await extractFileText("demo.doc", bytes)).unreadableReason).toContain("legacy Word");
  });

  it("rejects Office members disguised by ZIP path normalization", async () => {
    const zip = new JSZip();
    zip.file("nested/../word/document.xml", "<w:p><w:t>Demo</w:t></w:p>", { createFolders: false });
    const result = await extractFileText("demo.docx", await zip.generateAsync({ type: "uint8array" }));
    expect(result.unreadableReason).toContain("Unsafe Office member path");
  });
});
