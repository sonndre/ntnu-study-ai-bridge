import type { ChunkInput } from "../types.js";

const DEFAULT_MAX_CHARS = 8_000;

function splitLong(content: string, maxChars: number): string[] {
  if (content.length <= maxChars) return [content];
  const paragraphs = content.split(/\n{2,}/);
  const parts: string[] = [];
  let current = "";
  for (const paragraph of paragraphs) {
    if (current && current.length + paragraph.length + 2 > maxChars) {
      parts.push(current.trim());
      current = "";
    }
    if (paragraph.length > maxChars) {
      if (current) parts.push(current.trim());
      for (let offset = 0; offset < paragraph.length; offset += maxChars) parts.push(paragraph.slice(offset, offset + maxChars));
      current = "";
    } else {
      current += `${current ? "\n\n" : ""}${paragraph}`;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export function semanticChunks(markdown: string, options: { maxChars?: number; single?: boolean } = {}): ChunkInput[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const text = markdown.trim();
  if (!text) return [];
  if (options.single) return splitLong(text, maxChars).map((content) => ({ heading: null, locator: null, content }));
  const lines = text.split(/\r?\n/);
  const sections: Array<{ heading: string | null; locator: string | null; lines: string[] }> = [];
  let current = { heading: null as string | null, locator: null as string | null, lines: [] as string[] };
  const flush = () => {
    if (current.lines.join("\n").trim()) sections.push(current);
  };
  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      flush();
      const value = heading[2]!.trim();
      const locatorMatch = value.match(/^(?:Page|Slide|Sheet)\s+(.+)$/i);
      current = { heading: value, locator: locatorMatch ? value : null, lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return sections.flatMap((section) =>
    splitLong(section.lines.join("\n").trim(), maxChars).map((content, index) => ({
      heading: section.heading,
      locator: section.locator ? `${section.locator}${index ? ` part ${index + 1}` : ""}` : null,
      content
    }))
  );
}
