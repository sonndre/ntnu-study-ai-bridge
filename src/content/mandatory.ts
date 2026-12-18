import type { DocumentRecord } from "../types.js";
import { semanticChunks } from "./chunk.js";

export function mandatoryActivities(document: DocumentRecord): Array<Record<string, unknown>> {
  const sections = semanticChunks(document.content).filter(chunk => /(?:obligatorisk(?:e)?|mandatory|compulsory)\s+(?:aktivitet(?:er)?|activities|work|requirements)/iu.test(chunk.heading ?? ""));
  const activities: Array<Record<string, unknown>> = [];
  for (const section of sections) {
    const body = section.content.replace(/^#{1,6}[^\n]*\n?/, "").trim();
    const bullets = body.split(/\r?\n/).filter(line => /^\s*(?:[-*+]\s+|\d+[.)]\s+)/.test(line));
    const candidates = bullets.length ? bullets : body.split(/\n{2,}/);
    for (const candidate of candidates) {
      const title = candidate.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
      if (!title || /^(?:ingen|none|not applicable)\.?$/i.test(title)) continue;
      const target = candidate.match(/\[[^\]]+\]\((https?:\/\/[^\s)]+)/)?.[1];
      activities.push({ documentId: document.id, title: title.slice(0, 240), section: section.heading, sourceType: document.kind, authority: document.authority, url: target ?? document.url, sourcePageUrl: document.url, snippet: title.slice(0, 600), currentRequirement: true });
    }
  }
  return activities;
}
