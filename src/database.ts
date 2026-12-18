import { resolveCourse } from "./courses.js";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import path from "node:path";
import { mkdirSync, statSync } from "node:fs";
import type {
  Authority,
  ChunkInput,
  CourseRecord,
  CourseState,
  DocumentInput,
  DocumentRecord,
  SearchResult,
  SourceRecord,
  SourceType
} from "./types.js";
import { SOURCE_TYPES } from "./types.js";
import { jsonParse, nowIso, redactSensitiveText, sha256, stableId } from "./utils.js";
import { boundedWait, checkDatabaseIntegrity, type IntegrityResult } from "./diagnostics.js";

const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS courses (
        id INTEGER PRIMARY KEY,
        canvas_id TEXT UNIQUE,
        code TEXT NOT NULL COLLATE NOCASE,
        name TEXT NOT NULL,
        term TEXT,
        state TEXT NOT NULL DEFAULT 'unknown',
        start_at TEXT,
        end_at TEXT,
        canvas_url TEXT,
        default_view TEXT,
        enrollment_json TEXT,
        raw_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_synced_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS courses_code ON courses(code COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        authority TEXT NOT NULL,
        title TEXT NOT NULL,
        root_url TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        allowed_hosts_json TEXT NOT NULL DEFAULT '[]',
        allowed_path_prefixes_json TEXT NOT NULL DEFAULT '[]',
        include_patterns_json TEXT NOT NULL DEFAULT '[]',
        exclude_patterns_json TEXT NOT NULL DEFAULT '[]',
        max_depth INTEGER NOT NULL DEFAULT 5,
        max_pages INTEGER NOT NULL DEFAULT 500,
        manual INTEGER NOT NULL DEFAULT 0,
        discovered_from_document_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_synced_at TEXT,
        UNIQUE(course_id, canonical_url)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS sources_course ON sources(course_id, type);
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        authority TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT,
        canonical_url TEXT,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        mime_type TEXT,
        local_path TEXT,
        raw_html_path TEXT,
        source_updated_at TEXT,
        retrieved_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        removed_at TEXT,
        UNIQUE(source_id, external_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS documents_course_kind ON documents(course_id, kind);
      CREATE INDEX IF NOT EXISTS documents_canonical_url ON documents(canonical_url);
      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        heading TEXT,
        locator TEXT,
        content TEXT NOT NULL,
        UNIQUE(document_id, ordinal)
      ) STRICT;
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        chunk_id UNINDEXED,
        document_id UNINDEXED,
        course_code UNINDEXED,
        source_type UNINDEXED,
        title,
        heading,
        content,
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TABLE IF NOT EXISTS links (
        id INTEGER PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        from_document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
        to_source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        url TEXT NOT NULL,
        canonical_url TEXT NOT NULL,
        anchor_text TEXT NOT NULL DEFAULT '',
        classification TEXT NOT NULL,
        is_course_local INTEGER NOT NULL DEFAULT 0,
        discovered_at TEXT NOT NULL,
        UNIQUE(from_document_id, canonical_url, anchor_text)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS links_course ON links(course_id, classification);
      CREATE TABLE IF NOT EXISTS modules (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        canvas_id TEXT NOT NULL,
        title TEXT NOT NULL,
        position INTEGER NOT NULL,
        unlock_at TEXT,
        raw_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(course_id, canvas_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS module_items (
        id TEXT PRIMARY KEY,
        module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        canvas_id TEXT NOT NULL,
        content_id TEXT,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        position INTEGER NOT NULL,
        indent INTEGER NOT NULL DEFAULT 0,
        url TEXT,
        html_url TEXT,
        due_at TEXT,
        raw_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(module_id, canvas_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS module_items_order ON module_items(course_id, module_id, position);
      CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        canvas_id TEXT NOT NULL,
        assignment_group_id TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        due_at TEXT,
        unlock_at TEXT,
        lock_at TEXT,
        points_possible REAL,
        submission_types_json TEXT NOT NULL DEFAULT '[]',
        html_url TEXT,
        raw_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(course_id, canvas_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS assignments_due ON assignments(due_at);
      CREATE TABLE IF NOT EXISTS announcements (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        canvas_id TEXT NOT NULL,
        title TEXT NOT NULL,
        author TEXT,
        published_at TEXT,
        message TEXT NOT NULL DEFAULT '',
        html_url TEXT,
        raw_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(course_id, canvas_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS discussions (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        canvas_id TEXT NOT NULL,
        title TEXT NOT NULL,
        author TEXT,
        posted_at TEXT,
        message TEXT NOT NULL DEFAULT '',
        html_url TEXT,
        raw_json TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(course_id, canvas_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        name TEXT NOT NULL,
        display_name TEXT,
        folder TEXT,
        mime_type TEXT,
        size INTEGER,
        source_url TEXT NOT NULL,
        found_on_url TEXT,
        source_updated_at TEXT,
        etag TEXT,
        content_hash TEXT,
        local_path TEXT,
        extracted_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
        unreadable_reason TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_id, external_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS schedule_entries (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        week TEXT,
        date_text TEXT,
        starts_at TEXT,
        topic TEXT,
        lecture TEXT,
        exercise TEXT,
        material TEXT,
        deadline_text TEXT,
        raw_json TEXT NOT NULL,
        UNIQUE(document_id, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS schedule_dates ON schedule_entries(starts_at);
      CREATE TABLE IF NOT EXISTS deadlines (
        id TEXT PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        document_id TEXT REFERENCES documents(id) ON DELETE CASCADE,
        assignment_id TEXT REFERENCES assignments(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        due_at TEXT,
        date_text TEXT,
        source_type TEXT NOT NULL,
        confidence TEXT NOT NULL,
        url TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS deadlines_due ON deadlines(due_at);
      CREATE TABLE IF NOT EXISTS sync_runs (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        status TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        summary_json TEXT,
        warning_count INTEGER NOT NULL DEFAULT 0,
        error TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS changes (
        id INTEGER PRIMARY KEY,
        course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
        source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
        document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        change_type TEXT NOT NULL,
        title TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        detected_at TEXT NOT NULL,
        sync_run_id TEXT REFERENCES sync_runs(id) ON DELETE SET NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS changes_detected ON changes(detected_at, course_id);
    `
  },
  {
    version: 2,
    sql: `
      ALTER TABLE sources ADD COLUMN etag TEXT;
      ALTER TABLE sources ADD COLUMN last_modified TEXT;
    `
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS operation_leases (
        name TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS operation_leases_expiry ON operation_leases(expires_at);
    `
  },
  {
    version: 4,
    sql: `
      DELETE FROM changes WHERE document_id IN (
        SELECT id FROM documents
        WHERE lower(COALESCE(url,'')) LIKE '%idp.feide.no/%'
           OR lower(COALESCE(canonical_url,'')) LIKE '%idp.feide.no/%'
           OR lower(title) IN ('mangler informasjonskapsel','redirecting…','redirecting...')
      );
      DELETE FROM documents
        WHERE lower(COALESCE(url,'')) LIKE '%idp.feide.no/%'
           OR lower(COALESCE(canonical_url,'')) LIKE '%idp.feide.no/%'
           OR lower(title) IN ('mangler informasjonskapsel','redirecting…','redirecting...');
      DELETE FROM changes WHERE entity_id IN (
        SELECT id FROM deadlines WHERE lower(title) LIKE '%<table%' OR lower(COALESCE(date_text,'')) LIKE '%<table%'
      );
      DELETE FROM deadlines WHERE lower(title) LIKE '%<table%' OR lower(COALESCE(date_text,'')) LIKE '%<table%';
      DELETE FROM changes
        WHERE entity_type='deadline' AND change_type='removed_or_inaccessible'
          AND EXISTS (SELECT 1 FROM deadlines d WHERE d.id=changes.entity_id);
      DELETE FROM changes
        WHERE entity_type='deadline' AND change_type='new'
          AND id NOT IN (
            SELECT MIN(first_change.id) FROM changes first_change
            WHERE first_change.entity_type='deadline' AND first_change.change_type='new'
            GROUP BY first_change.entity_id
          );
    `
  },
  {
    version: 5,
    sql: `
      UPDATE files
      SET unreadable_reason='Extraction failed previously; queued for extraction retry',updated_at=updated_at
      WHERE lower(COALESCE(unreadable_reason,'')) LIKE '%dommatrix is not defined%'
         OR lower(COALESCE(unreadable_reason,'')) LIKE '%globalworkeroptions.workersrc%';
      DELETE FROM app_meta WHERE key='last_daily_sync_success_date';
    `
  },
  {
    version: 6,
    sql: `DELETE FROM app_meta WHERE key='last_daily_sync_success_date';`
  },
  {
    version: 7,
    sql: `
      ALTER TABLE deadlines ADD COLUMN extraction_method TEXT;
      CREATE VIEW visible_deadlines AS
        SELECT d.* FROM deadlines d
        WHERE d.source_type <> 'canvas_announcement' OR NOT EXISTS (
          SELECT 1 FROM deadlines structured
          WHERE structured.course_id=d.course_id
            AND julianday(structured.due_at)=julianday(d.due_at)
            AND (structured.source_type='canvas_assignment'
              OR (structured.source_type='course_webpage' AND structured.extraction_method IN ('table','assessment')))
        );
      DELETE FROM app_meta WHERE key='last_daily_sync_success_date';
    `
  },
  {
    version: 8,
    // Earlier versions also stamped courses when listing enrollments. Keep
    // evidence of actual Canvas source sync, without changing documents.
    sql: `
      UPDATE courses SET last_synced_at=(
        SELECT MAX(last_synced_at) FROM sources
        WHERE course_id=courses.id AND type='canvas'
      ) WHERE canvas_id IS NOT NULL;
      UPDATE sources SET authority='informational' WHERE type IN ('ntnu_course_site','ntnu_wiki');
      UPDATE documents SET authority='informational' WHERE kind IN ('ntnu_course_site','ntnu_wiki','website_file');
    `
  }
];

type Row = Record<string, unknown>;

function asCourse(row: Row): CourseRecord {
  return {
    id: Number(row.id),
    canvasId: row.canvas_id == null ? null : String(row.canvas_id),
    code: String(row.code),
    name: String(row.name),
    term: row.term == null ? null : String(row.term),
    state: String(row.state) as CourseState,
    startAt: row.start_at == null ? null : String(row.start_at),
    endAt: row.end_at == null ? null : String(row.end_at),
    canvasUrl: row.canvas_url == null ? null : String(row.canvas_url),
    defaultView: row.default_view == null ? null : String(row.default_view),
    enrollmentJson: row.enrollment_json == null ? null : String(row.enrollment_json),
    rawJson: row.raw_json == null ? null : String(row.raw_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastSyncedAt: row.last_synced_at == null ? null : String(row.last_synced_at)
  };
}

function asSource(row: Row): SourceRecord {
  return {
    id: String(row.id),
    courseId: Number(row.course_id),
    type: String(row.type) as SourceType,
    authority: String(row.authority) as Authority,
    title: String(row.title),
    rootUrl: String(row.root_url),
    canonicalUrl: String(row.canonical_url),
    allowedHosts: jsonParse(String(row.allowed_hosts_json), []),
    allowedPathPrefixes: jsonParse(String(row.allowed_path_prefixes_json), []),
    includePatterns: jsonParse(String(row.include_patterns_json), []),
    excludePatterns: jsonParse(String(row.exclude_patterns_json), []),
    maxDepth: Number(row.max_depth),
    maxPages: Number(row.max_pages),
    manual: Number(row.manual) === 1,
    discoveredFromDocumentId: row.discovered_from_document_id == null ? null : String(row.discovered_from_document_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    lastSyncedAt: row.last_synced_at == null ? null : String(row.last_synced_at)
  };
}

export class StudyDatabase {
  readonly raw: DatabaseSync;

  private integrityResult: IntegrityResult | null = null;
  private integrityCheck: Promise<IntegrityResult> | null = null;

  constructor(readonly filename: string) {
    if (filename !== ":memory:") mkdirSync(path.dirname(filename), { recursive: true });
    this.raw = new DatabaseSync(filename, { enableForeignKeyConstraints: true });
    // Claude starts separate Chat/Cowork/Code copies at the same time. Install
    // the busy handler before any pragma that may need SQLite's write lock.
    this.raw.exec("PRAGMA busy_timeout=15000;");
    const journalMode = String((this.raw.prepare("PRAGMA journal_mode").get() as Row).journal_mode ?? "");
    if (journalMode.toLowerCase() !== "wal") this.raw.exec("PRAGMA journal_mode=WAL;");
    this.raw.exec("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;");
    this.migrate();
    this.scrubStoredCanvasDownloadCredentials();
    this.repairCachedFileMetadata();
  }

  private repairCachedFileMetadata(): void {
    const normalize = (value: unknown): string | null => {
      if (value == null || value === "") return null;
      const timestamp = Date.parse(String(value));
      return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : String(value).slice(0, 200);
    };
    this.transaction(() => {
      if (this.getMeta("file_metadata_normalized_v1")) return;
      const files = this.raw.prepare("SELECT id,size,local_path,source_updated_at FROM files WHERE local_path IS NOT NULL OR source_updated_at IS NOT NULL").all() as Row[];
      for (const file of files) {
        let size = Number(file.size ?? 0);
        if (size <= 0 && file.local_path) {
          try {
            size = statSync(String(file.local_path)).size;
          } catch {
            // The next authenticated or public download will repair a missing file.
          }
        }
        this.raw.prepare("UPDATE files SET size=?,source_updated_at=? WHERE id=?")
          .run(size, normalize(file.source_updated_at), String(file.id));
      }
      const documents = this.raw.prepare("SELECT id,source_updated_at,metadata_json FROM documents").all() as Row[];
      for (const document of documents) {
        const metadata = jsonParse<Record<string, unknown>>(String(document.metadata_json ?? "{}"), {});
        const sourceUpdatedAt = normalize(document.source_updated_at ?? metadata.lastModified ?? metadata.pageModifiedAt);
        if (sourceUpdatedAt !== (document.source_updated_at == null ? null : String(document.source_updated_at))) {
          this.raw.prepare("UPDATE documents SET source_updated_at=? WHERE id=?").run(sourceUpdatedAt, String(document.id));
        }
      }
      this.setMeta("file_metadata_normalized_v1", "1");
    });
  }

  close(): void {
    this.raw.close();
  }

  migrate(): void {
    this.raw.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;");
    const applied = new Set(
      (this.raw.prepare("SELECT version FROM schema_migrations").all() as Row[]).map((row) => Number(row.version))
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.transaction(() => {
        // A second MCP process may have just migrated while we waited for the writer lock.
        if (this.raw.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(migration.version)) return;
        this.raw.exec(migration.sql);
        this.raw.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, nowIso());
      });
    }
  }

  private scrubStoredCanvasDownloadCredentials(): void {
    this.transaction(() => {
      const marker = this.raw.prepare("SELECT value FROM app_meta WHERE key='canvas_credentials_scrubbed_v1'").get() as Row | undefined;
      if (marker?.value === "1") return;

      const files = this.raw.prepare(`
        SELECT f.id,f.external_id,f.metadata_json,c.canvas_url FROM files f
        JOIN courses c ON c.id=f.course_id JOIN sources s ON s.id=f.source_id
        WHERE s.type='canvas' AND c.canvas_url IS NOT NULL
      `).all() as Row[];
      const updateFile = this.raw.prepare("UPDATE files SET source_url=?,metadata_json=? WHERE id=?");
      const updateDocument = this.raw.prepare("UPDATE documents SET url=?,canonical_url=? WHERE id=(SELECT extracted_document_id FROM files WHERE id=?)");
      for (const file of files) {
        const stableUrl = `${String(file.canvas_url).replace(/\/+$/, "")}/files/${encodeURIComponent(String(file.external_id))}`;
        updateFile.run(stableUrl, redactSensitiveText(String(file.metadata_json ?? "{}")), file.id as SQLInputValue);
        updateDocument.run(stableUrl, stableUrl, file.id as SQLInputValue);
      }
      for (const row of this.raw.prepare("SELECT id,summary_json,error FROM sync_runs WHERE summary_json IS NOT NULL OR error IS NOT NULL").all() as Row[]) {
        this.raw.prepare("UPDATE sync_runs SET summary_json=?,error=? WHERE id=?").run(
          row.summary_json == null ? null : redactSensitiveText(String(row.summary_json)),
          row.error == null ? null : redactSensitiveText(String(row.error)),
          row.id as SQLInputValue
        );
      }
      for (const row of this.raw.prepare("SELECT id,unreadable_reason FROM files WHERE unreadable_reason IS NOT NULL").all() as Row[]) {
        this.raw.prepare("UPDATE files SET unreadable_reason=? WHERE id=?").run(redactSensitiveText(String(row.unreadable_reason)), row.id as SQLInputValue);
      }
      this.raw.prepare(`
        INSERT INTO app_meta(key,value,updated_at) VALUES ('canvas_credentials_scrubbed_v1','1',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
      `).run(nowIso());
    });
  }

  transaction<T>(fn: () => T): T {
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.raw.exec("COMMIT");
      return result;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  health(checkIntegrity = true): { ok: boolean; integrity: string; migrationVersion: number } {
    const integrity = checkIntegrity ? String((this.raw.prepare("PRAGMA quick_check").get() as Row).quick_check) : "not_checked";
    const row = this.raw.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get() as Row;
    return { ok: integrity === "ok" || !checkIntegrity, integrity, migrationVersion: Number(row.version) };
  }

  async healthStatus(): Promise<Record<string, unknown>> {
    const basic = this.health(false);
    if (this.filename === ":memory:") return { ...this.health(), checkedAt: nowIso(), checkState: "complete" };
    if (!this.integrityResult || Date.now() - Date.parse(this.integrityResult.checkedAt) > 60_000) {
      this.integrityCheck ??= checkDatabaseIntegrity(this.filename).then(result => {
        this.integrityResult = result;
        return result;
      }).finally(() => { this.integrityCheck = null; });
    }
    const result = this.integrityCheck ? await boundedWait<IntegrityResult | null>(this.integrityCheck, 500, this.integrityResult) : this.integrityResult;
    return { ...basic, integrity: result?.integrity ?? "checking", checkedAt: result?.checkedAt ?? null, checkState: this.integrityCheck ? "checking" : "complete", ...(result?.error ? { error: result.error } : {}), ok: result ? result.integrity === "ok" : basic.ok };
  }

  setMeta(key: string, value: string): void {
    this.raw
      .prepare(
        "INSERT INTO app_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
      )
      .run(key, value, nowIso());
  }

  getMeta(key: string): string | null {
    const row = this.raw.prepare("SELECT value FROM app_meta WHERE key=?").get(key) as Row | undefined;
    return row ? String(row.value) : null;
  }

  acquireLease(name: string, owner: string, ttlMs: number, at = new Date()): boolean {
    const acquiredAt = at.toISOString();
    const expiresAt = new Date(at.getTime() + ttlMs).toISOString();
    const result = this.raw.prepare(`
      INSERT INTO operation_leases(name,owner,acquired_at,expires_at) VALUES(?,?,?,?)
      ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,acquired_at=excluded.acquired_at,expires_at=excluded.expires_at
      WHERE operation_leases.owner=excluded.owner OR operation_leases.expires_at<=excluded.acquired_at
    `).run(name, owner, acquiredAt, expiresAt);
    return Number(result.changes) > 0;
  }

  renewLease(name: string, owner: string, ttlMs: number, at = new Date()): boolean {
    const result = this.raw.prepare("UPDATE operation_leases SET expires_at=? WHERE name=? AND owner=?")
      .run(new Date(at.getTime() + ttlMs).toISOString(), name, owner);
    return Number(result.changes) > 0;
  }

  releaseLease(name: string, owner: string): boolean {
    const result = this.raw.prepare("DELETE FROM operation_leases WHERE name=? AND owner=?").run(name, owner);
    return Number(result.changes) > 0;
  }

  getLease(name: string, at = new Date()): Record<string, unknown> | null {
    const row = this.raw.prepare("SELECT name,owner,acquired_at,expires_at FROM operation_leases WHERE name=?").get(name) as Row | undefined;
    if (!row) return null;
    return {
      name: String(row.name),
      owner: String(row.owner),
      acquiredAt: String(row.acquired_at),
      expiresAt: String(row.expires_at),
      expired: String(row.expires_at) <= at.toISOString()
    };
  }

  ensureCourse(code: string, name = code): CourseRecord {
    const existing = this.findCourse(code);
    if (existing) return existing;
    return this.ensureManualCourse(code, name);
  }

  ensureManualCourse(code: string, name = code): CourseRecord {
    const existing = this.raw.prepare("SELECT * FROM courses WHERE canvas_id IS NULL AND code=?").get(code.toUpperCase()) as Row | undefined;
    if (existing) return asCourse(existing);
    const timestamp = nowIso();
    const result = this.raw
      .prepare("INSERT INTO courses(code,name,state,created_at,updated_at) VALUES(?,?, 'unknown',?,?)")
      .run(code.toUpperCase(), name, timestamp, timestamp);
    return this.getCourse(Number(result.lastInsertRowid))!;
  }

  upsertCourse(input: {
    canvasId: string;
    code: string;
    name: string;
    term?: string | null;
    state: CourseState;
    startAt?: string | null;
    endAt?: string | null;
    canvasUrl: string;
    defaultView?: string | null;
    enrollment?: unknown;
    raw?: unknown;
  }): CourseRecord {
    const timestamp = nowIso();
    this.raw
      .prepare(`
        INSERT INTO courses(canvas_id,code,name,term,state,start_at,end_at,canvas_url,default_view,enrollment_json,raw_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(canvas_id) DO UPDATE SET
          code=excluded.code,name=excluded.name,term=excluded.term,state=excluded.state,start_at=excluded.start_at,
          end_at=excluded.end_at,canvas_url=excluded.canvas_url,default_view=excluded.default_view,
          enrollment_json=excluded.enrollment_json,raw_json=excluded.raw_json,updated_at=excluded.updated_at
      `)
      .run(
        input.canvasId,
        input.code,
        input.name,
        input.term ?? null,
        input.state,
        input.startAt ?? null,
        input.endAt ?? null,
        input.canvasUrl,
        input.defaultView ?? null,
        input.enrollment === undefined ? null : JSON.stringify(input.enrollment),
        input.raw === undefined ? null : JSON.stringify(input.raw),
        timestamp,
        timestamp
      );
    const row = this.raw.prepare("SELECT * FROM courses WHERE canvas_id=?").get(input.canvasId) as Row;
    return asCourse(row);
  }

  getCourse(id: number): CourseRecord | null {
    const row = this.raw.prepare("SELECT * FROM courses WHERE id=?").get(id) as Row | undefined;
    return row ? asCourse(row) : null;
  }

  findCourse(identifier: string | number): CourseRecord | null {
    return resolveCourse(this.listCourses(true), identifier);
  }

  courseIds(identifiers: string[]): number[] {
    const courses = this.listCourses(true);
    return identifiers.map(identifier => {
      const course = resolveCourse(courses, identifier);
      if (!course) throw new Error("Course not found. Call study_refresh_courses and use a listed name, code or ID.");
      return course.id;
    });
  }

  listCourses(includePrevious = false): CourseRecord[] {
    const sql = includePrevious
      ? "SELECT * FROM courses ORDER BY state='current' DESC, code"
      : "SELECT * FROM courses WHERE state <> 'previous' ORDER BY state='current' DESC, code";
    return (this.raw.prepare(sql).all() as Row[]).map(asCourse);
  }

  upsertSource(input: {
    id?: string;
    courseId: number;
    type: SourceType;
    authority: Authority;
    title: string;
    rootUrl: string;
    canonicalUrl: string;
    allowedHosts?: string[];
    allowedPathPrefixes?: string[];
    includePatterns?: string[];
    excludePatterns?: string[];
    maxDepth?: number;
    maxPages?: number;
    manual?: boolean;
    discoveredFromDocumentId?: string | null;
  }): SourceRecord {
    const timestamp = nowIso();
    const id = input.id ?? stableId("src", input.courseId, input.canonicalUrl);
    this.raw
      .prepare(`
        INSERT INTO sources(id,course_id,type,authority,title,root_url,canonical_url,allowed_hosts_json,allowed_path_prefixes_json,
          include_patterns_json,exclude_patterns_json,max_depth,max_pages,manual,discovered_from_document_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(course_id,canonical_url) DO UPDATE SET
          type=excluded.type,authority=excluded.authority,title=excluded.title,root_url=excluded.root_url,
          allowed_hosts_json=excluded.allowed_hosts_json,allowed_path_prefixes_json=excluded.allowed_path_prefixes_json,
          include_patterns_json=excluded.include_patterns_json,exclude_patterns_json=excluded.exclude_patterns_json,
          max_depth=excluded.max_depth,max_pages=excluded.max_pages,
          manual=MAX(sources.manual,excluded.manual),discovered_from_document_id=COALESCE(sources.discovered_from_document_id,excluded.discovered_from_document_id),
          updated_at=excluded.updated_at
      `)
      .run(
        id,
        input.courseId,
        input.type,
        input.authority,
        input.title,
        input.rootUrl,
        input.canonicalUrl,
        JSON.stringify(input.allowedHosts ?? []),
        JSON.stringify(input.allowedPathPrefixes ?? []),
        JSON.stringify(input.includePatterns ?? []),
        JSON.stringify(input.excludePatterns ?? []),
        input.maxDepth ?? 5,
        input.maxPages ?? 500,
        input.manual ? 1 : 0,
        input.discoveredFromDocumentId ?? null,
        timestamp,
        timestamp
      );
    return this.getSourceByCanonical(input.courseId, input.canonicalUrl)!;
  }

  getSource(id: string): SourceRecord | null {
    const row = this.raw.prepare("SELECT * FROM sources WHERE id=?").get(id) as Row | undefined;
    return row ? asSource(row) : null;
  }

  getSourceByCanonical(courseId: number, canonicalUrl: string): SourceRecord | null {
    const row = this.raw.prepare("SELECT * FROM sources WHERE course_id=? AND canonical_url=?").get(courseId, canonicalUrl) as
      | Row
      | undefined;
    return row ? asSource(row) : null;
  }

  listSources(courseId?: number): SourceRecord[] {
    const rows = courseId === undefined
      ? (this.raw.prepare("SELECT * FROM sources ORDER BY course_id,type,title").all() as Row[])
      : (this.raw.prepare("SELECT * FROM sources WHERE course_id=? ORDER BY type,title").all(courseId) as Row[]);
    return rows.map(asSource);
  }

  markSourceSynced(sourceId: string, etag?: string | null, lastModified?: string | null): void {
    this.raw
      .prepare("UPDATE sources SET last_synced_at=?,etag=COALESCE(?,etag),last_modified=COALESCE(?,last_modified),updated_at=? WHERE id=?")
      .run(nowIso(), etag ?? null, lastModified ?? null, nowIso(), sourceId);
  }

  sourceHttpMetadata(sourceId: string): { etag: string | null; lastModified: string | null } {
    const row = this.raw.prepare("SELECT etag,last_modified FROM sources WHERE id=?").get(sourceId) as Row | undefined;
    return { etag: row?.etag == null ? null : String(row.etag), lastModified: row?.last_modified == null ? null : String(row.last_modified) };
  }

  upsertDocument(input: DocumentInput, chunks: ChunkInput[], syncRunId?: string, recordChanges = true): { record: DocumentRecord; change: "added" | "updated" | "unchanged" } {
    const id = input.id ?? stableId("doc", input.sourceId, input.externalId);
    const timestamp = input.retrievedAt ?? nowIso();
    const contentHash = sha256(input.content);
    const existing = this.raw.prepare("SELECT * FROM documents WHERE id=? OR (source_id=? AND external_id=?) LIMIT 1").get(id, input.sourceId, input.externalId) as
      | Row
      | undefined;
    const finalId = existing ? String(existing.id) : id;
    const change = !existing ? "added" : String(existing.content_hash) === contentHash ? "unchanged" : "updated";
    const indexMetadataChanged = Boolean(existing && (
      String(existing.title) !== input.title || String(existing.kind) !== String(input.kind) || Number(existing.course_id) !== input.courseId
    ));
    this.transaction(() => {
      this.raw
        .prepare(`
          INSERT INTO documents(id,course_id,source_id,external_id,kind,authority,title,url,canonical_url,content,content_hash,mime_type,
            local_path,raw_html_path,source_updated_at,retrieved_at,metadata_json,created_at,updated_at,removed_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)
          ON CONFLICT(id) DO UPDATE SET
            course_id=excluded.course_id,source_id=excluded.source_id,external_id=excluded.external_id,kind=excluded.kind,
            authority=excluded.authority,title=excluded.title,url=excluded.url,canonical_url=excluded.canonical_url,
            content=excluded.content,content_hash=excluded.content_hash,mime_type=excluded.mime_type,local_path=excluded.local_path,
            raw_html_path=excluded.raw_html_path,source_updated_at=excluded.source_updated_at,retrieved_at=excluded.retrieved_at,
            metadata_json=excluded.metadata_json,updated_at=excluded.updated_at,removed_at=NULL
        `)
        .run(
          finalId,
          input.courseId,
          input.sourceId,
          input.externalId,
          input.kind,
          input.authority,
          input.title,
          input.url ?? null,
          input.canonicalUrl ?? input.url ?? null,
          input.content,
          contentHash,
          input.mimeType ?? null,
          input.localPath ?? null,
          input.rawHtmlPath ?? null,
          input.sourceUpdatedAt ?? null,
          timestamp,
          JSON.stringify(input.metadata ?? {}),
          existing ? String(existing.created_at) : timestamp,
          timestamp
        );
      if (change !== "unchanged" || indexMetadataChanged || !this.raw.prepare("SELECT 1 FROM chunks WHERE document_id=? LIMIT 1").get(finalId)) {
        this.raw.prepare("DELETE FROM chunks_fts WHERE document_id=?").run(finalId);
        this.raw.prepare("DELETE FROM chunks WHERE document_id=?").run(finalId);
        const course = this.getCourse(input.courseId)!;
        chunks.forEach((chunk, ordinal) => {
          const chunkId = stableId("chunk", finalId, ordinal, chunk.heading);
          this.raw
            .prepare("INSERT INTO chunks(id,document_id,ordinal,heading,locator,content) VALUES(?,?,?,?,?,?)")
            .run(chunkId, finalId, ordinal, chunk.heading, chunk.locator, chunk.content);
          this.raw
            .prepare("INSERT INTO chunks_fts(chunk_id,document_id,course_code,source_type,title,heading,content) VALUES(?,?,?,?,?,?,?)")
            .run(chunkId, finalId, course.code, input.kind, input.title, chunk.heading ?? "", chunk.content);
        });
      }
      if (change !== "unchanged" && recordChanges) {
        this.recordChange({
          courseId: input.courseId,
          sourceId: input.sourceId,
          documentId: finalId,
          entityType: "document",
          entityId: finalId,
          changeType: change === "added" ? "new" : "changed",
          title: input.title,
          before: existing ? { contentHash: existing.content_hash, sourceUpdatedAt: existing.source_updated_at } : null,
          after: { contentHash, sourceUpdatedAt: input.sourceUpdatedAt ?? null },
          syncRunId
        });
      }
    });
    return { record: this.getDocument(finalId)!, change };
  }

  getDocument(idOrUrl: string): DocumentRecord | null {
    const rows = this.raw.prepare("SELECT * FROM documents WHERE id=? OR canonical_url=? OR url=? LIMIT 2").all(idOrUrl, idOrUrl, idOrUrl) as Row[];
    if (rows.length > 1) throw new Error("Multiple documents have this URL. Use the document ID from study_search.");
    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      courseId: Number(row.course_id),
      sourceId: String(row.source_id),
      externalId: String(row.external_id),
      kind: String(row.kind),
      authority: String(row.authority) as Authority,
      title: String(row.title),
      url: row.url == null ? null : String(row.url),
      canonicalUrl: row.canonical_url == null ? null : String(row.canonical_url),
      content: String(row.content),
      contentHash: String(row.content_hash),
      mimeType: row.mime_type == null ? null : String(row.mime_type),
      localPath: row.local_path == null ? null : String(row.local_path),
      rawHtmlPath: row.raw_html_path == null ? null : String(row.raw_html_path),
      sourceUpdatedAt: row.source_updated_at == null ? null : String(row.source_updated_at),
      retrievedAt: String(row.retrieved_at),
      metadata: jsonParse(String(row.metadata_json), {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      removedAt: row.removed_at == null ? null : String(row.removed_at)
    };
  }

  listDocuments(courseId?: number, kind?: string): DocumentRecord[] {
    const clauses: string[] = ["removed_at IS NULL"];
    const args: SQLInputValue[] = [];
    if (courseId !== undefined) { clauses.push("course_id=?"); args.push(courseId); }
    if (kind) { clauses.push("kind=?"); args.push(kind); }
    const rows = this.raw.prepare(`SELECT id FROM documents WHERE ${clauses.join(" AND ")} ORDER BY title`).all(...args) as Row[];
    return rows.map((row) => this.getDocument(String(row.id))!).filter(Boolean);
  }

  getChunk(id: string): { id: string; documentId: string; heading: string | null; locator: string | null; content: string } | null {
    const row = this.raw.prepare("SELECT * FROM chunks WHERE id=?").get(id) as Row | undefined;
    return row
      ? {
          id: String(row.id), documentId: String(row.document_id), heading: row.heading == null ? null : String(row.heading),
          locator: row.locator == null ? null : String(row.locator), content: String(row.content)
        }
      : null;
  }

  search(query: string, options: { courses?: string[]; sourceTypes?: string[]; limit?: number; contentOnly?: boolean; titleOnly?: boolean } = {}): SearchResult[] {
    const limit = Math.min(Math.max(options.limit ?? 10, 1), 100);
    const clauses = ["chunks_fts MATCH ?", "d.removed_at IS NULL"];
    const columns = options.contentOnly ? ["heading", "content"] : options.titleOnly ? ["title"] : undefined;
    const args: SQLInputValue[] = [ftsQuery(query, columns)];
    // A document title is repeated on every chunk. Count it once before LIMIT.
    if (options.titleOnly) clauses.push("ch.ordinal=0");
    if (options.courses?.length) {
      clauses.push(`c.id IN (${options.courses.map(() => "?").join(",")})`);
      args.push(...this.courseIds(options.courses));
    }
    if (options.sourceTypes?.length) {
      const sourceTypes = normalizeSourceTypeFilters(options.sourceTypes);
      clauses.push(`d.kind IN (${sourceTypes.map(() => "?").join(",")})`);
      args.push(...sourceTypes);
    }
    args.push(limit);
    const rows = this.raw.prepare(`
      SELECT f.chunk_id,f.document_id,fi.id AS file_id,c.canvas_id,c.term,c.code AS course_code,c.name AS course_name,d.kind AS source_type,
        CASE WHEN d.kind IN ('ntnu_course_site','ntnu_wiki','website_file') THEN 'informational' ELSE d.authority END AS authority,
        d.retrieved_at,fi.unreadable_reason,CASE WHEN json_valid(fi.metadata_json) THEN json_extract(fi.metadata_json,'$.pendingDownload') END AS pending_download,
        d.title,ch.heading,ch.locator,d.url,bm25(chunks_fts, 0,0,0,0,2.0,1.5,1.0) AS rank,
        snippet(chunks_fts,6,'','',' … ',24) AS snippet
      FROM chunks_fts f
      JOIN chunks ch ON ch.id=f.chunk_id
      JOIN documents d ON d.id=f.document_id
      JOIN courses c ON c.id=d.course_id
      LEFT JOIN files fi ON fi.extracted_document_id=d.id
      WHERE ${clauses.join(" AND ")}
      ORDER BY rank ASC
      LIMIT ?
    `).all(...args) as Row[];
    return rows.map((row) => ({
      chunkId: String(row.chunk_id), documentId: String(row.document_id), fileId: row.file_id == null ? null : String(row.file_id), courseCode: String(row.course_code),
      canvasId: row.canvas_id == null ? null : String(row.canvas_id), term: row.term == null ? null : String(row.term),
      retrievedAt: String(row.retrieved_at), pendingDownload: !!row.pending_download, unreadableReason: row.unreadable_reason == null ? null : String(row.unreadable_reason),
      courseName: String(row.course_name), sourceType: String(row.source_type), authority: String(row.authority) as Authority,
      title: String(row.title), heading: row.heading == null ? null : String(row.heading), locator: row.locator == null ? null : String(row.locator),
      url: row.url == null ? null : String(row.url), score: -Number(row.rank), snippet: safeSearchSnippet(String(row.snippet))
    }));
  }

  replaceLinks(courseId: number, documentId: string, links: Array<{ url: string; canonicalUrl: string; text: string; classification: string; isCourseLocal: boolean; toSourceId?: string | null }>): void {
    this.transaction(() => {
      this.raw.prepare("DELETE FROM links WHERE from_document_id=?").run(documentId);
      const statement = this.raw.prepare(`
        INSERT OR IGNORE INTO links(course_id,from_document_id,to_source_id,url,canonical_url,anchor_text,classification,is_course_local,discovered_at)
        VALUES(?,?,?,?,?,?,?,?,?)
      `);
      for (const link of links) statement.run(courseId, documentId, link.toSourceId ?? null, link.url, link.canonicalUrl, link.text, link.classification, link.isCourseLocal ? 1 : 0, nowIso());
    });
  }

  recordChange(input: {
    courseId: number; sourceId?: string | null; documentId?: string | null; entityType: string; entityId: string;
    changeType: string; title: string; before?: unknown; after?: unknown; syncRunId?: string;
  }): void {
    this.raw.prepare(`
      INSERT INTO changes(course_id,source_id,document_id,entity_type,entity_id,change_type,title,before_json,after_json,detected_at,sync_run_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(input.courseId, input.sourceId ?? null, input.documentId ?? null, input.entityType, input.entityId, input.changeType, input.title,
      input.before === undefined || input.before === null ? null : JSON.stringify(input.before),
      input.after === undefined || input.after === null ? null : JSON.stringify(input.after), nowIso(), input.syncRunId ?? null);
  }

  startSync(scope: unknown): string {
    const id = stableId("sync", nowIso(), Math.random());
    this.raw.prepare("INSERT INTO sync_runs(id,started_at,status,scope_json) VALUES(?,?,'running',?)").run(id, nowIso(), JSON.stringify(scope));
    return id;
  }

  finishSync(id: string, status: "completed" | "failed", summary?: unknown, error?: string): void {
    const result = this.raw.prepare("UPDATE sync_runs SET completed_at=?,status=?,summary_json=?,warning_count=?,error=? WHERE id=? AND status='running'").run(
      nowIso(), status, summary === undefined ? null : JSON.stringify(summary),
      summary && typeof summary === "object" && "warnings" in summary && Array.isArray((summary as { warnings: unknown[] }).warnings)
        ? (summary as { warnings: unknown[] }).warnings.length : 0,
      error ?? null, id
    );
    if (result.changes) this.setMeta("last_sync", nowIso());
  }

  syncProgress(runId: string, phase: string, details: { course?: string; selector?: string; file?: string; url?: string } = {}): void {
    this.setMeta("sync_progress", JSON.stringify({ runId, phase, ...details, updatedAt: nowIso() }));
  }

  failRunningSyncs(error: string): void {
    this.raw.prepare("UPDATE sync_runs SET completed_at=?,status='failed',error=? WHERE status='running'").run(nowIso(), error);
  }

  recoverExpiredSyncs(at = nowIso()): number {
    // One SQL statement fences recovery against a simultaneous lease renewal or
    // acquisition by another Claude copy. A status poll must not fail a live job.
    const result = this.raw.prepare(`
      UPDATE sync_runs SET completed_at=?,status='failed',error=? WHERE status='running'
      AND NOT EXISTS(SELECT 1 FROM operation_leases WHERE name='sync' AND expires_at>?)
    `).run(at, "Synchronization was interrupted: its lease expired or the worker process ended. Indexed data was retained. Call study_start_sync to retry.", at);
    return Number(result.changes);
  }

  getSyncRun(id: string): Record<string, unknown> | null {
    const row = this.raw.prepare("SELECT * FROM sync_runs WHERE id=?").get(id) as Row | undefined;
    return row ? this.asSyncRun(row) : null;
  }

  getRunningSync(): Record<string, unknown> | null {
    const row = this.raw.prepare("SELECT * FROM sync_runs WHERE status='running' ORDER BY started_at DESC LIMIT 1").get() as Row | undefined;
    return row ? this.asSyncRun(row) : null;
  }

  getLatestSync(): Record<string, unknown> | null {
    const row = this.raw.prepare("SELECT * FROM sync_runs ORDER BY started_at DESC,rowid DESC LIMIT 1").get() as Row | undefined;
    return row ? this.asSyncRun(row) : null;
  }

  private asSyncRun(row: Row): Record<string, unknown> {
    const parse = (value: unknown): unknown => {
      if (value == null) return null;
      try { return JSON.parse(String(value)); } catch { return String(value); }
    };
    const progress = jsonParse<Record<string, unknown>>(this.getMeta("sync_progress") ?? "{}", {});
    return {
      id: String(row.id),
      startedAt: String(row.started_at),
      completedAt: row.completed_at == null ? null : String(row.completed_at),
      status: String(row.status),
      scope: parse(row.scope_json),
      summary: parse(row.summary_json),
      progress: progress.runId === row.id ? progress : null,
      warningCount: Number(row.warning_count ?? 0),
      error: row.error == null ? null : String(row.error)
    };
  }

  stats(): Record<string, number> {
    const tables = ["courses", "sources", "documents", "chunks", "files", "assignments", "announcements", "changes"];
    return Object.fromEntries(tables.map((table) => {
      const row = this.raw.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as Row;
      return [table, Number(row.count)];
    }));
  }
}

export function ftsQuery(query: string, columns?: string[]): string {
  const terms = query
    .normalize("NFKC")
    .match(/[\p{L}\p{N}_-]+/gu)
    ?.map(norwegianSearchStem)
    .map((term) => `"${term.replaceAll('"', '""')}"*`)
    .slice(0, 20) ?? [];
  if (terms.length === 0) throw new Error("Search query must contain at least one word");
  const expression = terms.join(" AND ");
  return columns?.length ? `{${columns.join(" ")}} : (${expression})` : expression;
}

const HIGHLIGHT_OPEN = "";
const HIGHLIGHT_CLOSE = "";

export function safeSearchSnippet(value: string): string {
  const withoutUrlHighlights = value
    .replace(/\]\(([^)]*)\)/g, (whole, target: string) => whole.replace(target, target.replaceAll(HIGHLIGHT_OPEN, "").replaceAll(HIGHLIGHT_CLOSE, "")))
    .replace(/https?:\/\/[^\s<>)]+/gi, (url) => url.replaceAll(HIGHLIGHT_OPEN, "").replaceAll(HIGHLIGHT_CLOSE, ""));
  return withoutUrlHighlights.replaceAll(HIGHLIGHT_OPEN, "«").replaceAll(HIGHLIGHT_CLOSE, "»");
}

function norwegianSearchStem(term: string): string {
  const lower = term.toLocaleLowerCase("nb-NO");
  for (const ending of ["hetene", "heter", "ende", "elser", "ane", "ene", "erte", "erer", "er", "en", "et", "e"] as const) {
    if (lower.endsWith(ending) && lower.length - ending.length >= 4) return term.slice(0, -ending.length);
  }
  return term;
}

export function normalizeSourceTypeFilters(values: string[]): string[] {
  const aliases: Record<string, string[]> = {
    file: ["canvas_file", "website_file"],
    page: ["canvas_page", "ntnu_wiki", "ntnu_course_site"],
    website: ["ntnu_wiki", "ntnu_course_site", "website_file"]
  };
  const allowed = new Set<string>([...SOURCE_TYPES, ...Object.keys(aliases)]);
  const invalid = values.filter((value) => !allowed.has(value));
  if (invalid.length > 0) throw new Error(`Unknown source_types: ${invalid.join(", ")}. Allowed values: ${[...allowed].join(", ")}`);
  return [...new Set(values.flatMap((value) => aliases[value] ?? [value]))];
}

export function migrationCount(): number {
  return MIGRATIONS.length;
}
