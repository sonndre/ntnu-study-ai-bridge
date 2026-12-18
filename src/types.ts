export type CourseState = "current" | "upcoming" | "previous" | "unknown";

export type SourceType =
  | "canvas"
  | "canvas_page"
  | "canvas_assignment"
  | "canvas_announcement"
  | "canvas_discussion"
  | "canvas_file"
  | "ntnu_wiki"
  | "ntnu_course_site"
  | "website_file"
  | "external_reference"
  | "video_platform"
  | "unknown";

export const SOURCE_TYPES: SourceType[] = [
  "canvas", "canvas_page", "canvas_assignment", "canvas_announcement", "canvas_discussion", "canvas_file",
  "ntnu_wiki", "ntnu_course_site", "website_file", "external_reference", "video_platform", "unknown"
];

export const SOURCE_TYPE_FILTER_ALIASES = ["file", "page", "website"] as const;

export type Authority =
  | "authoritative"
  | "official_course_material"
  | "informational"
  | "external_reference"
  | "unknown";

export interface CourseRecord {
  id: number;
  canvasId: string | null;
  code: string;
  name: string;
  term: string | null;
  state: CourseState;
  startAt: string | null;
  endAt: string | null;
  canvasUrl: string | null;
  defaultView: string | null;
  enrollmentJson: string | null;
  rawJson: string | null;
  createdAt: string;
  updatedAt: string;
  lastSyncedAt: string | null;
}

export interface SourceRecord {
  id: string;
  courseId: number;
  type: SourceType;
  authority: Authority;
  title: string;
  rootUrl: string;
  canonicalUrl: string;
  allowedHosts: string[];
  allowedPathPrefixes: string[];
  includePatterns: string[];
  excludePatterns: string[];
  maxDepth: number;
  maxPages: number;
  manual: boolean;
  discoveredFromDocumentId: string | null;
  createdAt: string;
  updatedAt: string;
  lastSyncedAt: string | null;
}

export interface DocumentInput {
  id?: string;
  courseId: number;
  sourceId: string;
  externalId: string;
  kind: SourceType | string;
  authority: Authority;
  title: string;
  url?: string | null;
  canonicalUrl?: string | null;
  content: string;
  mimeType?: string | null;
  localPath?: string | null;
  rawHtmlPath?: string | null;
  sourceUpdatedAt?: string | null;
  retrievedAt?: string;
  metadata?: Record<string, unknown>;
}

export interface DocumentRecord extends Required<Omit<DocumentInput, "id" | "metadata">> {
  id: string;
  contentHash: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  removedAt: string | null;
}

export interface ChunkInput {
  heading: string | null;
  locator: string | null;
  content: string;
}

export interface SearchResult {
  retrievedAt: string;
  pendingDownload: boolean;
  unreadableReason: string | null;
  canvasId: string | null;
  term: string | null;
  chunkId: string;
  documentId: string;
  fileId: string | null;
  courseCode: string;
  courseName: string;
  sourceType: string;
  authority: Authority;
  title: string;
  heading: string | null;
  locator: string | null;
  url: string | null;
  score: number;
  snippet: string;
}

export interface ExtractedLink {
  url: string;
  canonicalUrl: string;
  text: string;
  rel: string | null;
  isFile: boolean;
}

export interface ExtractedPage {
  headingSource?: "source" | "page_title_fallback";
  title: string;
  markdown: string;
  headings: string[];
  links: ExtractedLink[];
  tables: Array<{ headers: string[]; rows: string[][] }>;
  canonicalUrl: string;
  sourceUpdatedAt: string | null;
  robots: { noindex: boolean; nofollow: boolean };
}

export interface CrawlPolicy {
  rootUrl: string;
  allowedHosts: string[];
  allowedPathPrefixes: string[];
  maxDepth: number;
  maxPages: number;
  includePatterns: string[];
  excludePatterns: string[];
}

export interface CrawlPageResult {
  url: string;
  canonicalUrl: string;
  depth: number;
  status: number;
  etag: string | null;
  lastModified: string | null;
  page: ExtractedPage | null;
  rawHtml?: string;
  notModified: boolean;
}

export interface SyncWarning {
  course?: string;
  selector?: string;
  source?: string;
  message: string;
}

export interface CourseSyncSummary {
  selector?: string;
  course: string;
  canvas: Record<string, number>;
  canvasRefresh?: { at: string; status: "complete" | "partial" } | null;
  websites: Record<string, number>;
  changes: { added: number; updated: number; removed: number };
  warnings: SyncWarning[];
}

export interface SyncSummary {
  startedAt: string;
  completedAt: string;
  courses: CourseSyncSummary[];
  warnings: SyncWarning[];
}

export interface FileExtraction {
  text: string;
  unit: "page" | "slide" | "sheet" | "document" | "archive" | "none";
  units: Array<{ number: number; label: string; text: string }>;
  metadata: Record<string, unknown>;
  unreadableReason: string | null;
}
