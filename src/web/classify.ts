import type { Authority, SourceType } from "../types.js";
import { canonicalizeUrl, isAllowlistedHost, isFileUrl } from "./url.js";

export interface LinkClassification {
  type: SourceType;
  authority: Authority;
  crawlable: boolean;
  reason: string;
}

export function classifyExternalLink(input: string, allowlist = ["canvas.ntnu.no", "wiki.math.ntnu.no", "*.ntnu.no"]): LinkClassification {
  const canonical = canonicalizeUrl(input);
  if (!canonical) return { type: "unknown", authority: "unknown", crawlable: false, reason: "unsupported or invalid URL" };
  const url = new URL(canonical);
  if (url.hostname === "canvas.ntnu.no") return { type: "canvas", authority: "authoritative", crawlable: false, reason: "Canvas content" };
  if (/(?:panopto|mediasite|youtube|youtu\.be|vimeo)/i.test(url.hostname)) {
    return { type: "video_platform", authority: "external_reference", crawlable: false, reason: "video or external tool platform" };
  }
  const allowed = url.protocol === "https:" && !url.port && url.hostname.endsWith(".ntnu.no") && isAllowlistedHost(url.hostname, allowlist);
  if (isFileUrl(canonical)) {
    return allowed
      ? { type: "website_file", authority: "informational", crawlable: true, reason: "file on an allowlisted academic host" }
      : { type: "external_reference", authority: "external_reference", crawlable: false, reason: "file outside the academic allowlist" };
  }
  if (allowed && url.hostname === "wiki.math.ntnu.no") {
    return { type: "ntnu_wiki", authority: "informational", crawlable: true, reason: "NTNU Math Wiki link" };
  }
  if (allowed) {
    return { type: "ntnu_course_site", authority: "informational", crawlable: true, reason: "allowlisted NTNU website" };
  }
  return { type: "external_reference", authority: "external_reference", crawlable: false, reason: "external reference only" };
}
