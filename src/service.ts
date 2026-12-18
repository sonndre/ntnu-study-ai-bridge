import { version } from "./version.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { DateTime } from "luxon";
import type { Logger } from "pino";
import type { AppConfig, CourseSourceConfig } from "./config.js";
import { existsSync } from "node:fs";
import { addConfiguredSource, loadConfig } from "./config.js";
import type { StudyDatabase } from "./database.js";
import type { AppPaths } from "./paths.js";
import { hasBrowserProfile } from "./paths.js";
import type { CourseRecord, CourseSyncSummary, SearchResult, SourceRecord, SyncSummary } from "./types.js";
import { SOURCE_TYPES, SOURCE_TYPE_FILTER_ALIASES } from "./types.js";
import { checkCanvasAuthentication, interactiveLogin, logoutCanvas, withCanvasPage } from "./canvas/browser.js";
import { CanvasReadOnlyClient } from "./canvas/client.js";
import type { CanvasSyncEngine } from "./canvas/sync.js";
import { canvasHistory } from "./canvas/freshness.js";
import { CanvasAuthenticationError } from "./canvas/errors.js";
import { lookupCourseSources, validateManualSource, isTrustedSource, sourceFromManualConfig } from "./sources.js";
import { selector } from "./courses.js";
import { jsonParse, redactSensitiveText, nowIso, osloDateTime, parseRelativeDate } from "./utils.js";
import { classifyExternalLink } from "./web/classify.js";
import { inferCourseScope } from "./web/url.js";
import { cachedWindowsDailyTaskStatus, removeWindowsDailyTask, renderDailyChangeReport, showWindowsChangeNotification, windowsDailyTaskStatus } from "./daily.js";
import { classifyStudyChanges, importantWarningMessages, notificationBatch, warningFingerprint } from "./briefing.js";
import { isNoOpFileChange } from "./content/file-changes.js";
import { mandatoryActivities as extractMandatoryActivities } from "./content/mandatory.js";
import { boundedWait } from "./diagnostics.js";

function canvasRecovery(state: string): string {
  if (state === "unchecked_after_error" || state === "profile_present_unchecked") {
    return "Session unverified. Check the network and browser, then retry study_refresh_courses.";
  }
  return "Call study_begin_login and complete FEIDE/MFA in the visible browser.";
}

type Row = Record<string, unknown>;
type SyncOptions = { courses?: string[]; downloadFiles?: boolean; crawlWebsites?: boolean };
type SyncLaunch = { started: boolean; runId: string | null; status: string; promise?: Promise<SyncSummary> };

function placeholders(values: unknown[]): string {
  return values.map(() => "?").join(",");
}

function asObject(row: Row): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase()), value]));
}

const PUBLIC_CHANGE_KEYS: Record<string, string> = {
  source_updated_at: "sourceUpdatedAt",
  content_hash: "contentHash",
  extracted_document_id: "documentId",
  unreadable_reason: "unreadableReason",
  due_at: "dueAt",
  date_text: "dateText"
};

function publicChangeSnapshot(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, 50).map(publicChangeSnapshot);
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && value.length > 1_500) {
      const text = value.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
      return `${text.slice(0, 1_500)}${text.length > 1_500 ? "…" : ""}`;
    }
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (["local_path", "localPath", "raw_json", "rawJson", "metadata_json", "metadataJson"].includes(key)) continue;
    const publicKey = PUBLIC_CHANGE_KEYS[key] ?? key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
    let publicValue = publicChangeSnapshot(item);
    if (typeof publicValue === "string" && /(?:updatedAt|sourceUpdatedAt|dueAt)$/i.test(publicKey)) {
      const timestamp = Date.parse(publicValue);
      if (Number.isFinite(timestamp)) publicValue = new Date(timestamp).toISOString();
    }
    output[publicKey] = publicValue;
  }
  return output;
}

export class StudyService {
  private readonly instanceId = randomUUID();
  private readonly syncJobs = new Map<string, Promise<SyncSummary>>();
  private loginTask: Promise<void> | null = null;

  constructor(
    readonly database: StudyDatabase,
    readonly config: AppConfig,
    readonly paths: AppPaths,
    readonly logger?: Logger,
    private readonly canvasSession: typeof withCanvasPage = withCanvasPage
  ) {}

  async login(): Promise<void> {
    const owner = `${this.instanceId}:login:${randomUUID()}`;
    if (!this.database.acquireLease("canvas-login", owner, 20 * 60_000)) throw new Error("A Canvas login browser is already active");
    if (!this.database.acquireLease("canvas-browser", owner, 20 * 60_000)) {
      this.database.releaseLease("canvas-login", owner);
      throw new Error("The dedicated Canvas browser is busy with a synchronization; try again when study_sync_status is idle");
    }
    const heartbeat = setInterval(() => {
      this.database.renewLease("canvas-login", owner, 20 * 60_000);
      this.database.renewLease("canvas-browser", owner, 20 * 60_000);
    }, 30_000);
    heartbeat.unref();
    try {
      await interactiveLogin(this.paths, this.config.canvasBaseUrl, this.logger, 15 * 60_000, () => {
        this.database.setMeta("canvas_login_state", "waiting_for_user");
      });
      this.database.setMeta("canvas_auth_state", "authenticated");
      this.database.setMeta("canvas_auth_checked_at", nowIso());
      this.database.setMeta("canvas_last_authenticated_at", nowIso());
      this.database.setMeta("canvas_login_state", "authenticated");
      this.database.setMeta("canvas_login_error", "");
    } finally {
      clearInterval(heartbeat);
      this.database.releaseLease("canvas-browser", owner);
      this.database.releaseLease("canvas-login", owner);
    }
  }

  beginLogin(): Record<string, unknown> {
    const activeLease = this.database.getLease("canvas-login");
    if (this.loginTask || (activeLease && !activeLease.expired)) {
      return { started: false, state: this.database.getMeta("canvas_login_state") ?? "starting", lease: activeLease };
    }
    const owner = `${this.instanceId}:login:${randomUUID()}`;
    if (!this.database.acquireLease("canvas-login", owner, 20 * 60_000)) {
      return { started: false, state: "already_running", lease: this.database.getLease("canvas-login") };
    }
    if (!this.database.acquireLease("canvas-browser", owner, 20 * 60_000)) {
      this.database.releaseLease("canvas-login", owner);
      return { started: false, state: "browser_busy", message: "A synchronization is using the dedicated browser. Try again when study_sync_status is idle." };
    }
    this.database.setMeta("canvas_login_state", "starting_browser");
    this.database.setMeta("canvas_login_started_at", nowIso());
    this.database.setMeta("canvas_login_error", "");
    const heartbeat = setInterval(() => {
      this.database.renewLease("canvas-login", owner, 20 * 60_000);
      this.database.renewLease("canvas-browser", owner, 20 * 60_000);
    }, 30_000);
    heartbeat.unref();
    let authenticated = false;
    const task = interactiveLogin(this.paths, this.config.canvasBaseUrl, this.logger, 15 * 60_000, () => {
      this.database.setMeta("canvas_login_state", "waiting_for_user");
    }).then(() => {
      const completedAt = nowIso();
      this.database.setMeta("canvas_auth_state", "authenticated");
      this.database.setMeta("canvas_auth_checked_at", completedAt);
      this.database.setMeta("canvas_last_authenticated_at", completedAt);
      this.database.setMeta("canvas_login_state", "authenticated");
      this.database.setMeta("canvas_login_completed_at", completedAt);
      this.database.setMeta("canvas_login_error", "");
      authenticated = true;
    }).catch((error) => {
      this.database.setMeta("canvas_login_state", "failed");
      this.database.setMeta("canvas_login_error", error instanceof Error ? error.message : String(error));
    }).finally(() => {
      clearInterval(heartbeat);
      this.database.releaseLease("canvas-browser", owner);
      this.database.releaseLease("canvas-login", owner);
      this.loginTask = null;
      if (authenticated) {
        const osloDate = DateTime.now().setZone(this.config.timezone).toFormat("yyyy-LL-dd");
        const launch = this.launchSync({}, "post_login");
        if (launch.started && launch.promise) {
          this.database.setMeta("last_daily_sync_attempt_date", osloDate);
          void launch.promise.then((summary) => this.completeDailyRefresh(summary, osloDate, this.config.notifyImportantChanges)).catch((error) => {
            this.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Initial post-login synchronization failed");
          });
        }
      }
    });
    this.loginTask = task;
    return {
      started: true,
      state: "starting_browser",
      message: "A dedicated browser is opening. Complete FEIDE and MFA there, then ask Claude to check study_status."
    };
  }

  async logout(): Promise<void> {
    const owner = this.instanceId + ":logout";
    if (!this.database.acquireLease("canvas-browser", owner, 120_000)) throw new Error("Browser busy. Wait for login or sync to finish before logout.");
    try {
      await logoutCanvas(this.paths);
    } finally {
      this.database.releaseLease("canvas-browser", owner);
    }
    this.database.setMeta("canvas_auth_state", "logged_out");
    this.database.setMeta("canvas_auth_checked_at", nowIso());
  }

  async status(liveAuthCheck = false): Promise<Record<string, unknown>> {
    this.database.recoverExpiredSyncs();
    let authState = this.database.getMeta("canvas_auth_state") ?? (hasBrowserProfile(this.paths) ? "profile_present_unchecked" : "not_logged_in");
    const loginLease = this.database.getLease("canvas-login");
    if (liveAuthCheck && hasBrowserProfile(this.paths) && (!loginLease || loginLease.expired)) {
      const owner = this.instanceId + ":auth-check";
      if (!this.database.acquireLease("canvas-browser", owner, 120_000)) throw new Error("Browser busy. Use status --offline or wait for synchronization.");
      try {
        authState = (await checkCanvasAuthentication(this.paths, this.config.canvasBaseUrl, this.logger)) ? "authenticated" : "expired_or_not_authenticated";
      } finally {
        this.database.releaseLease("canvas-browser", owner);
      }
      this.database.setMeta("canvas_auth_state", authState);
      this.database.setMeta("canvas_auth_checked_at", nowIso());
      if (authState === "authenticated") this.database.setMeta("canvas_last_authenticated_at", nowIso());
    }
    const activeSync = this.database.getRunningSync();
    const syncLease = this.database.getLease("sync");
    const [databaseHealth, legacyTask] = await Promise.all([
      this.database.healthStatus(),
      boundedWait(windowsDailyTaskStatus(), 500, cachedWindowsDailyTaskStatus())
    ]);
    const actions: string[] = [];
    const history = canvasHistory(this.database);
    const cached = this.database.listCourses(true);
    const undated = cached.filter(c => c.state === "unknown");
    if (undated.length && this.config.currentCoursesOnly && !this.config.monitorCourseStates.includes("unknown")) {
      actions.push("Your monitor settings skip courses of unknown date. Pick a listed selector to sync one or add unknown to monitorCourseStates.");
    }
    if (authState === "authenticated") actions.push("Call study_refresh_courses to check for new Canvas subjects, then study_start_sync to index selected content.");
    if (authState !== "authenticated") actions.push(canvasRecovery(authState));
    if (legacyTask.installed) actions.push("The portfolio Windows task is installed. Ask Claude to disable it if first-launch daily sync should be the only schedule.");
    return {
      name: "NTNU Study AI Bridge",
      version,
      database: databaseHealth,
      canvas: {
        state: authState,
        checkedAt: this.database.getMeta("canvas_auth_checked_at"),
        lastAuthenticatedAt: this.database.getMeta("canvas_last_authenticated_at"),
        browserProfilePresent: hasBrowserProfile(this.paths),
        login: {
          state: this.database.getMeta("canvas_login_state") ?? "idle",
          startedAt: this.database.getMeta("canvas_login_started_at"),
          completedAt: this.database.getMeta("canvas_login_completed_at"),
          error: this.database.getMeta("canvas_login_error") || null,
          active: Boolean(loginLease && !loginLease.expired)
        },
        lastRosterCheck: this.roster().checkedAt,
        lastRosterError: this.database.getMeta("canvas_refresh_error") || null,
        lastContentRefresh: history.lastContentRefresh,
        contentRefreshStatus: history.contentRefreshStatus,
        lastSuccessfulRefresh: this.database.getMeta("last_successful_canvas_sync"),
        timestampMeaning: "lastContentRefresh includes partial Canvas content. lastSuccessfulRefresh requires a warning-free Canvas pass for the selected scope. Login and enrollment checks advance neither."
      },
      lastSync: this.database.getMeta("last_sync"),
      currentSync: activeSync ? { ...activeSync, lease: syncLease } : null,
      latestSync: this.database.getLatestSync(),
      dailyMonitoring: {
        enabled: this.config.syncOnFirstClaudeLaunchEachDay,
        lastAttemptDate: this.database.getMeta("last_daily_sync_attempt_date"),
        lastSuccessDate: this.database.getMeta("last_daily_sync_success_date"),
        notifyImportantChanges: this.config.notifyImportantChanges,
        timezone: this.config.timezone,
        legacyWindowsTask: legacyTask
      },
      dailyChangeReport: { file: path.basename(this.paths.dailyReport), generatedAt: this.database.getMeta("last_daily_report") },
      activeCourses: cached.filter(c => c.state === "current").length,
      courseCounts: {
        cached: cached.length,
        current: cached.filter(c => c.state === "current").length,
        upcoming: cached.filter(c => c.state === "upcoming").length,
        previous: cached.filter(c => c.state === "previous").length,
        unknown: undated.length,
        monitored: this.selectCourses(cached).length
      },
      indexed: this.database.stats(),
      searchableSourceTypes: SOURCE_TYPES,
      sourceTypeAliases: SOURCE_TYPE_FILTER_ALIASES,
      mcp: "ready",
      warnings: this.recentWarnings(),
      actions
    };
  }

  private recentWarnings(): SyncSummary["warnings"] {
    const rows = this.database.raw.prepare("SELECT summary_json,error FROM sync_runs WHERE status IN ('completed','failed') ORDER BY started_at DESC,rowid DESC LIMIT 20").all() as Row[];
    const warnings: SyncSummary["warnings"] = [];
    const coveredCourses = new Set<string>();
    let includedGlobalRun = false;
    for (const row of rows) {
      try {
        const summary = JSON.parse(String(row.summary_json ?? "{}")) as Partial<SyncSummary>;
        const courses = summary.courses ?? [];
        for (const warning of summary.warnings ?? []) {
          // Older summaries include selectors on the course, but omit them on warnings.
          const matches = courses.filter(c => c.course === warning.course);
          const key = warning.selector ?? (matches.length === 1 ? matches[0]?.selector : undefined);
          const identity = key ?? warning.course;
          if (identity ? coveredCourses.has(identity) : includedGlobalRun) continue;
          warnings.push({ course: warning.course, ...(key && { selector: key }), source: warning.source, message: warning.message ?? String(warning) });
        }
        if (row.error && !includedGlobalRun) warnings.push({ message: String(row.error) });
        for (const c of courses) {
          if (c.canvas && Object.keys(c.canvas).length === 0 && c.selector?.startsWith("canvas:")) continue;
          coveredCourses.add(c.selector ?? c.course);
        }
        includedGlobalRun = true;
      } catch {
        // An interrupted run may not have a valid summary yet.
      }
    }
    return [...new Map(warnings.map((warning) => [`${warning.selector ?? warning.course ?? ""}\0${warning.source ?? ""}\0${warning.message}`, warning])).values()].slice(0, 20);
  }

  private roster() {
    return jsonParse<{ checkedAt: string | null; ids: string[] }>(this.database.getMeta("canvas_roster"), { checkedAt: null, ids: [] });
  }

  private async withRoster(consume: (engine: CanvasSyncEngine, courses: CourseRecord[]) => Promise<void>): Promise<void> {
    const owner = this.instanceId + ":canvas:" + randomUUID();
    if (!this.database.acquireLease("canvas-browser", owner, 600_000)) {
      throw new Error("Canvas is busy. Check study_status and study_sync_status, then retry.");
    }
    const heartbeat = setInterval(() => this.database.renewLease("canvas-browser", owner, 600_000), 30_000);
    heartbeat.unref();
    let received = false;
    try {
      if (!hasBrowserProfile(this.paths)) throw new CanvasAuthenticationError("No dedicated Canvas browser profile");
      await this.canvasSession(this.paths, this.config.canvasBaseUrl, this.logger, async (context, page) => {
        const client = new CanvasReadOnlyClient(context, page, this.config.canvasBaseUrl, this.logger);
        const { CanvasSyncEngine } = await import("./canvas/sync.js");
        const engine = new CanvasSyncEngine(client, this.database, this.config, this.paths, this.logger);
        const discovered = await engine.discoverCourses();
        received = true;
        this.database.setMeta("canvas_auth_state", "authenticated");
        this.database.setMeta("canvas_auth_checked_at", nowIso());
        this.database.setMeta("canvas_last_authenticated_at", nowIso());
        this.database.setMeta("canvas_refresh_error", "");
        await consume(engine, discovered);
      });
    } catch (error) {
      if (error instanceof CanvasAuthenticationError) {
        this.database.setMeta("canvas_auth_state", hasBrowserProfile(this.paths) ? "expired_or_not_authenticated" : "not_logged_in");
        this.database.setMeta("canvas_auth_checked_at", nowIso());
      } else if (!received) {
        this.database.setMeta("canvas_auth_state", "unchecked_after_error");
      }
      const message = error instanceof CanvasAuthenticationError
        ? error.message + ". Call study_begin_login and complete FEIDE in the browser."
        : error instanceof Error ? redactSensitiveText(error.message) : "Canvas unavailable. Check connectivity and retry.";
      if (!received) this.database.setMeta("canvas_refresh_error", message);
      throw new Error(message);
    } finally {
      clearInterval(heartbeat);
      this.database.releaseLease("canvas-browser", owner);
    }
  }

  async refreshCourses(): Promise<Record<string, unknown>> {
    const previous = new Set(this.database.listCourses(true).map(c => c.canvasId));
    let error: string | null = null;
    try {
      await this.withRoster(async () => {});
    } catch (failure) {
      error = (failure as Error).message;
    }
    const roster = this.roster();
    return {
      refreshed: !error,
      error,
      checkedAt: roster.checkedAt,
      newCanvasIds: error ? [] : roster.ids.filter(id => !previous.has(id)),
      courses: this.listCourses(true),
      message: error ? "Showing cached courses only. Retry study_refresh_courses after recovery."
        : "Roster checked. Cached-only courses were retained. Use study_start_sync with the chosen selector to index content."
    };
  }

  listCourses(includePrevious = false): Array<Record<string, unknown>> {
    const history = canvasHistory(this.database);
    const { checkedAt, ids } = this.roster();
    const seen = new Set(ids);
    const stale = !checkedAt || Date.now() - Date.parse(checkedAt) > 86_400_000 || !!this.database.getMeta("canvas_refresh_error");
    return this.database.listCourses(includePrevious).map((course) => {
      const sources = this.database.listSources(course.id).filter(source => this.sourceIsInScope(source));
      return {
        selector: selector(course),
        enrollment: !course.canvasId ? "manual" : !checkedAt ? "unchecked" : seen.has(course.canvasId) ? "seen" : "cached_only",
        rosterCheckedAt: checkedAt,
        rosterStale: stale,
        canvasId: course.canvasId,
        code: course.code,
        name: course.name,
        term: course.term,
        state: course.state,
        sources: [...new Set(sources.map(source => source.type))],
        ...history.forRecord(course, sources)
      };
    });
  }

  listSources(courseIdentifier?: string): Array<Record<string, unknown>> {
    const history = canvasHistory(this.database);
    const course = courseIdentifier ? this.requireCourse(courseIdentifier) : null;
    return this.database.listSources(course?.id).filter((source) => this.sourceIsInScope(source)).map((source) => ({
      id: source.id,
      course: this.database.getCourse(source.courseId)?.code,
      type: source.type,
      title: source.title,
      authority: source.authority,
      rootUrl: source.rootUrl,
      allowedHosts: source.allowedHosts,
      allowedPathPrefixes: source.allowedPathPrefixes,
      bounds: { maxDepth: source.maxDepth, maxPages: source.maxPages },
      manual: source.manual,
      ...history.forRecord(source)
    }));
  }

  private sourceIsInScope(source: SourceRecord): boolean {
    return isTrustedSource(source, this.config);
  }

  suggestSources(course: string, checkCatalogue = false) {
    const cached = this.database.findCourse(course);
    if (cached) return lookupCourseSources(this.database, cached, this.config, checkCatalogue);
    const code = course.trim().toUpperCase();
    if (!/^[A-ZÆØÅ]{2,5}\d{4}$/.test(code)) throw new Error("Use a course code or a known course selector.");
    return lookupCourseSources(this.database, { id: null, code, term: null }, this.config, checkCatalogue);
  }

  private attachmentTarget(identifier: string): CourseRecord {
    const existing = this.database.findCourse(identifier);
    if (existing) return existing;
    if (!/^[a-zæøå]{2,5}\d{4}$/iu.test(identifier.trim())) {
      throw new Error("Choose a listed course or give a course code for a new manual entry.");
    }
    return this.database.ensureCourse(identifier.trim().toUpperCase());
  }

  async addSource(courseIdentifier: string, url: string): Promise<Record<string, unknown>> {
    url = validateManualSource(url, this.config);
    const classification = classifyExternalLink(url, this.config.websiteAllowlist);
    if (!classification.crawlable || classification.type === "website_file") {
      throw new Error(classification.reason);
    }
    const course = this.attachmentTarget(courseIdentifier);
    const scope = inferCourseScope(url);
    const sourceConfig: CourseSourceConfig = {
      type: classification.type === "ntnu_wiki" ? "ntnu_wiki" : "ntnu_course_site",
      root: url,
      allowedHosts: scope.allowedHosts,
      allowedPathPrefixes: scope.allowedPathPrefixes,
      maxDepth: this.config.websiteMaxDepth,
      maxPages: this.config.websiteMaxPages,
      includePatterns: [],
      excludePatterns: []
    };
    const binding = course.canvasId ? selector(course) : "manual:" + course.code;
    const owner = this.instanceId + ":config:" + randomUUID();
    if (!this.database.acquireLease("source-config", owner, 30_000)) throw new Error("Source configuration is busy. Retry in a moment.");
    try {
      const saved = await addConfiguredSource(this.paths, binding, sourceConfig);
      this.config.courses = saved.courses;
    } finally {
      this.database.releaseLease("source-config", owner);
    }
    const source = sourceFromManualConfig(this.database, course, sourceConfig, this.config);
    return { course: course.code, source: this.listSources(selector(course)).find((item) => item.id === source.id) };
  }

  private launchSync(options: SyncOptions, trigger: string): SyncLaunch {
    const owner = `${this.instanceId}:sync:${randomUUID()}`;
    if (!this.database.acquireLease("sync", owner, 10 * 60_000)) {
      const running = this.database.getRunningSync();
      return { started: false, runId: running ? String(running.id) : null, status: "already_running" };
    }
    this.database.failRunningSyncs("The previous process ended before its synchronization completed");
    const runId = this.database.startSync({ ...options, trigger });
    const heartbeat = setInterval(() => this.database.renewLease("sync", owner, 10 * 60_000), 30_000);
    heartbeat.unref();
    const promise = this.executeSync(options, runId).finally(() => {
      clearInterval(heartbeat);
      this.database.releaseLease("sync", owner);
      this.syncJobs.delete(runId);
    });
    this.syncJobs.set(runId, promise);
    void promise.catch((error) => this.logger?.warn({ runId, error: error instanceof Error ? error.message : String(error) }, "Background synchronization failed"));
    return { started: true, runId, status: "running", promise };
  }

  startSyncJob(options: SyncOptions = {}, trigger = "manual"): Record<string, unknown> {
    const launch = this.launchSync(options, trigger);
    return {
      started: launch.started,
      runId: launch.runId,
      status: launch.status,
      message: launch.started
        ? "Synchronization started in the background. Use study_sync_status with the runId to follow it."
        : "Another Claude session is already synchronizing. Use study_sync_status to follow it."
    };
  }

  syncJobStatus(runId?: string): Record<string, unknown> {
    this.database.recoverExpiredSyncs();
    if (runId) {
      const run = this.database.getSyncRun(runId);
      if (!run) throw new Error(`Synchronization job not found: ${runId}`);
      return { ...run, activeInThisProcess: this.syncJobs.has(runId), lease: this.database.getLease("sync") };
    }
    const running = this.database.getRunningSync();
    return running
      ? { ...running, activeInThisProcess: this.syncJobs.has(String(running.id)), lease: this.database.getLease("sync") }
      : { status: "idle", lastSync: this.database.getMeta("last_sync"), latestRun: this.database.getLatestSync(), lease: this.database.getLease("sync") };
  }

  async sync(options: SyncOptions = {}): Promise<SyncSummary> {
    const launch = this.launchSync(options, "blocking_compatibility");
    if (!launch.started || !launch.promise) throw new Error(`A synchronization is already running${launch.runId ? ` (${launch.runId})` : ""}`);
    return launch.promise;
  }

  private async executeSync(options: SyncOptions, runId: string): Promise<SyncSummary> {
    const startedAt = nowIso();
    const downloadFiles = options.downloadFiles ?? this.config.downloadFiles;
    const crawlWebsites = options.crawlWebsites ?? this.config.crawlCourseWebsites;
    const summaries = new Map<number, CourseSyncSummary>();
    const globalWarnings: SyncSummary["warnings"] = [];
    try {
      this.database.syncProgress(runId, "starting");
      const { repairCachedIndex } = await import("./index-repair.js");
      globalWarnings.push(...await repairCachedIndex(this.database, this.config.timezone, runId));
      const repairWarnings = globalWarnings.length;
      this.database.syncProgress(runId, "discovering_courses");
      try {
        await this.withRoster(async (engine, discovered) => {
          const current = new Set(discovered.map(c => c.id));
          const selected = this.selectCourses(this.database.listCourses(true), options.courses);
          for (const course of selected) {
            if (!course.canvasId) continue;
            if (!current.has(course.id)) {
              globalWarnings.push({ course: course.code, selector: selector(course), source: "Canvas", message: selector(course) + " absent from roster. Kept cached data." });
              continue;
            }
            this.database.syncProgress(runId, "canvas_course", { course: course.code, selector: selector(course) });
            const result = await engine.syncCourse(course, runId, downloadFiles);
            summaries.set(course.id, { ...result.summary, selector: selector(course) });
          }
        });
        const issues = [...summaries.values()].flatMap(summary => summary.warnings);
        if (issues.some(w => /session is not authenticated|session.*expired|authentication.*expired/i.test(w.message))) {
          this.database.setMeta("canvas_auth_state", "expired_or_not_authenticated");
          this.database.setMeta("canvas_auth_checked_at", nowIso());
          globalWarnings.push({ source: "Canvas", message: "Canvas authentication expired. Call study_begin_login." });
        } else if (summaries.size && !issues.length && globalWarnings.length === repairWarnings) {
          this.database.setMeta("last_successful_canvas_sync", nowIso());
        }
      } catch (error) {
        globalWarnings.push({ source: "Canvas", message: (error as Error).message });
      }

      const enabledWebsites = new Set<string>();
      // Re-read attachments added by another CLI or MCP process.
      if (existsSync(this.paths.config)) this.config.courses = (await loadConfig(this.paths)).courses;
      for (const entry of this.config.courses) {
        for (const root of entry.sources) {
          try {
            validateManualSource(root.root, this.config);
            const manual = /^manual:([a-zæøå]{2,5}\d{4})$/iu.exec(entry.course);
            const course = manual ? this.database.ensureManualCourse(manual[1]!) : this.attachmentTarget(entry.course);
            const source = sourceFromManualConfig(this.database, course, root, this.config);
            enabledWebsites.add(source.id);
          } catch (error) {
            globalWarnings.push({ source: "Configured website skipped", message: (error as Error).message });
          }
        }
      }
      const selectedCourses = this.selectCourses(this.database.listCourses(true), options.courses);
      if (!selectedCourses.length && !globalWarnings.length) globalWarnings.push({ source: "Canvas", message: "No courses matched the monitored states. Use study_list_courses with include_previous and sync a listed selector explicitly." });
      if (crawlWebsites) {
        const { WebsiteSyncEngine } = await import("./web/sync.js");
        const websites = new WebsiteSyncEngine(this.database, this.config, this.paths, this.logger);
        for (const course of selectedCourses) {
          let summary = summaries.get(course.id);
          if (!summary) {
            summary = { course: course.code, selector: selector(course), canvas: {}, websites: {}, changes: { added: 0, updated: 0, removed: 0 }, warnings: [] };
            summaries.set(course.id, summary);
          }
          const websiteSources = this.database.listSources(course.id).filter((item) => item.type === "ntnu_wiki" || item.type === "ntnu_course_site");
          for (const source of websiteSources.filter(item => enabledWebsites.has(item.id) && this.sourceIsInScope(item))) {
            try {
              this.database.syncProgress(runId, "website", { course: course.code, url: source.rootUrl });
              await websites.syncSource(course, source, runId, downloadFiles, summary);
            } catch (error) {
              summary.warnings.push({ course: course.code, source: source.title, message: error instanceof Error ? error.message : String(error) });
            }
          }
        }
      }
      const completedAt = nowIso();
      const courseSummaries = [...summaries.values()];
      const summary: SyncSummary = {
        startedAt,
        completedAt,
        courses: courseSummaries,
        warnings: [...globalWarnings, ...courseSummaries.flatMap(course =>
          course.warnings.map(warning => ({ ...warning, selector: course.selector })))]
      };
      this.database.syncProgress(runId, "completed");
      this.database.finishSync(runId, "completed", summary);
      return summary;
    } catch (error) {
      this.database.finishSync(runId, "failed", undefined, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async dailySync(options: { courses?: string[]; notify?: boolean } = {}): Promise<Record<string, unknown>> {
    const summary = await this.sync({ courses: options.courses });
    return this.completeDailyRefresh(summary, DateTime.now().setZone(this.config.timezone).toFormat("yyyy-LL-dd"), options.notify ?? false, options.courses ?? []);
  }

  startDailyLaunchSync(): Record<string, unknown> {
    this.database.recoverExpiredSyncs();
    if (!this.config.syncOnFirstClaudeLaunchEachDay) return { started: false, reason: "disabled" };
    const osloDate = DateTime.now().setZone(this.config.timezone).toFormat("yyyy-LL-dd");
    if (this.database.getMeta("last_daily_sync_success_date") === osloDate) return { started: false, reason: "already_completed_today", osloDate };
    if (this.database.getMeta("last_daily_sync_attempt_date") === osloDate && this.database.getRunningSync()) {
      return { started: false, reason: "already_running", osloDate, run: this.database.getRunningSync() };
    }
    const launch = this.launchSync({}, "first_claude_launch");
    if (!launch.started || !launch.promise) return { started: false, reason: "another_process_is_syncing", osloDate, runId: launch.runId };
    this.database.setMeta("last_daily_sync_attempt_date", osloDate);
    void launch.promise.then((summary) => this.completeDailyRefresh(summary, osloDate, this.config.notifyImportantChanges)).catch((error) => {
      this.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, "Daily launch synchronization failed");
    });
    return { started: true, runId: launch.runId, osloDate };
  }

  private async completeDailyRefresh(summary: SyncSummary, osloDate: string, notify: boolean, courses: string[] = []): Promise<Record<string, unknown>> {
    const changes = this.recentChanges(summary.startedAt, courses, 0, 500);
    const classified = classifyStudyChanges(changes, new Date(summary.completedAt));
    await writeFile(this.paths.dailyReport, renderDailyChangeReport(summary, classified), "utf8");
    this.database.setMeta("last_daily_report", summary.completedAt);
    const lastCanvasRefresh = this.database.getMeta("last_successful_canvas_sync");
    if (lastCanvasRefresh && lastCanvasRefresh >= summary.startedAt) this.database.setMeta("last_daily_sync_success_date", osloDate);

    const previousCursor = Number(this.database.getMeta("last_notification_change_id") ?? 0);
    const notification = notificationBatch(classified, previousCursor);
    const importantWarnings = importantWarningMessages(summary.warnings);
    const warningHash = warningFingerprint(importantWarnings);
    const warningCount = warningHash === this.database.getMeta("last_notification_warning_hash") ? 0 : importantWarnings.length;
    const notified = notify ? await showWindowsChangeNotification(notification.changes.length, warningCount, notification.critical) : false;
    if (notification.nextCursor > previousCursor) this.database.setMeta("last_notification_change_id", String(notification.nextCursor));
    this.database.setMeta("last_notification_warning_hash", warningHash);
    return {
      summary,
      changes: classified.length,
      importantChanges: notification.changes.length,
      criticalChanges: notification.critical,
      warnings: summary.warnings.length,
      importantWarnings: importantWarnings.length,
      report: this.paths.dailyReport,
      notified
    };
  }

  private selectCourses(courses: CourseRecord[], identifiers?: string[]): CourseRecord[] {
    if (identifiers?.length) {
      const selected = identifiers.map(identifier => this.requireCourse(identifier));
      return [...new Map(selected.map(c => [c.id, c])).values()];
    }
    return this.config.currentCoursesOnly ? courses.filter(course => this.config.monitorCourseStates.includes(course.state)) : courses;
  }

  private requireCourse(identifier: string | number): CourseRecord {
    const course = this.database.findCourse(identifier);
    if (!course) throw new Error("Course not found. Call study_refresh_courses, then use an exact name, code or listed selector.");
    return course;
  }

  courseOverview(identifier: string): Record<string, unknown> {
    const course = this.requireCourse(identifier);
    const history = canvasHistory(this.database);
    const trusted = this.database.listSources(course.id).filter(source => this.sourceIsInScope(source));
    const sources = trusted.map((source) => ({
      type: source.type, title: source.title, url: source.rootUrl, authority: source.authority, ...history.forRecord(source)
    }));
    const assignments = this.database.raw.prepare("SELECT name,due_at,html_url FROM assignments WHERE course_id=? AND (due_at IS NULL OR due_at >= ?) ORDER BY due_at LIMIT 10").all(course.id, nowIso()) as Row[];
    const announcements = this.database.raw.prepare("SELECT title,author,published_at,html_url FROM announcements WHERE course_id=? ORDER BY published_at DESC LIMIT 5").all(course.id) as Row[];
    const counts = this.database.raw.prepare("SELECT kind,COUNT(*) AS count FROM documents WHERE course_id=? AND removed_at IS NULL GROUP BY kind ORDER BY kind").all(course.id) as Row[];
    const overview = this.database.listDocuments(course.id, "canvas").find((document) => document.externalId.startsWith("course:"));
    return {
      course: { canvasId: course.canvasId, code: course.code, name: course.name, term: course.term, state: course.state, canvasUrl: course.canvasUrl, ...history.forRecord(course, trusted) },
      summary: overview?.content ?? null,
      sources,
      documentCounts: Object.fromEntries(counts.map((row) => [String(row.kind), Number(row.count)])),
      upcomingAssignments: assignments.map(asObject),
      latestAnnouncements: announcements.map(asObject)
    };
  }

  courseStructure(identifier: string): Record<string, unknown> {
    const course = this.requireCourse(identifier);
    const modules = this.database.raw.prepare("SELECT id,title,position FROM modules WHERE course_id=? ORDER BY position").all(course.id) as Row[];
    const canvasModules = modules.map((module) => ({
      title: module.title,
      position: module.position,
      items: (this.database.raw.prepare("SELECT type,title,position,indent,html_url,due_at FROM module_items WHERE module_id=? ORDER BY position,indent").all(module.id as string) as Row[]).map(asObject)
    }));
    const files = (this.database.raw.prepare(`
      SELECT f.id AS file_id,f.external_id,f.extracted_document_id AS document_id,f.name,f.display_name,f.mime_type,f.size,
             f.source_url,f.found_on_url,f.unreadable_reason,f.source_id,s.type AS source_type
      FROM files f JOIN sources s ON s.id=f.source_id WHERE f.course_id=? ORDER BY f.name
    `).all(course.id) as Row[]).map(asObject);
    const websites = this.database.listSources(course.id).filter((source) => this.sourceIsInScope(source) && (source.type === "ntnu_wiki" || source.type === "ntnu_course_site")).map((source) => ({
      source: { id: source.id, type: source.type, title: source.title, url: source.rootUrl },
      pages: this.database.listDocuments(course.id, source.type).filter((document) => document.sourceId === source.id).map((document) => ({ id: document.id, title: document.title, url: document.url, sourceUpdatedAt: document.sourceUpdatedAt, headings: document.metadata.headings ?? [], headingSource: document.metadata.headingSource ?? "source" })),
      files: files.filter((file) => file.sourceId === source.id)
    }));
    return { course: `${course.code} – ${course.name}`, canvas: { modules: canvasModules, files: files.filter((file) => file.sourceType === "canvas") }, websites };
  }

  search(query: string, options: { courses?: string[]; sourceTypes?: string[]; limit?: number } = {}): SearchResult[] {
    return this.database.search(query, options);
  }

  read(identifier: string, options: { offset?: number; length?: number } = {}): Record<string, unknown> {
    const chunk = this.database.getChunk(identifier);
    const document = this.database.getDocument(chunk?.documentId ?? identifier);
    if (!document) throw new Error(`Document or chunk not found: ${identifier}`);
    const course = this.database.getCourse(document.courseId)!;
    const content = chunk?.content ?? document.content;
    const offset = Math.max(options.offset ?? 0, 0);
    const length = Math.min(Math.max(options.length ?? 12_000, 1), 50_000);
    const file = this.database.raw.prepare("SELECT id,metadata_json,unreadable_reason FROM files WHERE extracted_document_id=? LIMIT 1").get(document.id) as Row | undefined;
    return {
      documentId: document.id,
      fileId: file?.id ?? null,
      pendingDownload: jsonParse<{pendingDownload?: boolean}>(String(file?.metadata_json), {}).pendingDownload ?? false,
      unreadableReason: file?.unreadable_reason ?? null,
      chunkId: chunk?.id ?? null,
      course: { code: course.code, name: course.name, canvasId: course.canvasId, term: course.term },
      sourceType: document.kind,
      authority: ["ntnu_course_site", "ntnu_wiki", "website_file"].includes(document.kind) ? "informational" : document.authority,
      title: document.title,
      section: chunk?.heading ?? null,
      headingSource: document.metadata.headingSource ?? "source",
      locator: chunk?.locator ?? null,
      url: document.url,
      sourceUpdatedAt: document.sourceUpdatedAt,
      retrievedAt: document.retrievedAt,
      range: { offset, returned: Math.min(length, Math.max(0, content.length - offset)), total: content.length },
      content: content.slice(offset, offset + length)
    };
  }

  getPage(identifier: string): Record<string, unknown> {
    const document = this.database.getDocument(identifier);
    if (!document) throw new Error(`Page not found: ${identifier}`);
    return this.read(document.id, { length: 50_000 });
  }

  getFileText(identifier: string, pages?: string, options: { offset?: number; length?: number } = {}): Record<string, unknown> {
    const files = this.database.raw.prepare("SELECT * FROM files WHERE id=? OR external_id=? OR extracted_document_id=? LIMIT 2").all(identifier, identifier, identifier) as Row[];
    if (files.length > 1) throw new Error("Multiple files match. Use the file_id from study_course_structure.");
    const row = files[0];
    if (!row) throw new Error(`File not found by file_id or document_id: ${identifier}`);
    if (!row.extracted_document_id) {
      const course = this.database.getCourse(Number(row.course_id));
      return {
        fileId: row.id,
        documentId: null,
        course: course?.code ?? null,
        name: row.name,
        mimeType: row.mime_type,
        sourceUrl: row.source_url,
        foundOnUrl: row.found_on_url,
        unreadableReason: row.unreadable_reason ?? "No extracted text",
        availableUnits: { type: "none", total: 0 },
        content: ""
      };
    }
    const document = this.database.getDocument(String(row.extracted_document_id))!;
    let content = document.content;
    const extraction = document.metadata.extraction && typeof document.metadata.extraction === "object" ? document.metadata.extraction as Record<string, unknown> : {};
    const unitType = String(document.metadata.unit ?? "document");
    const declaredUnits = Number(unitType === "page" ? extraction.pages : unitType === "slide" ? extraction.slides : 0);
    let totalUnits = Number.isFinite(declaredUnits) && declaredUnits > 0 ? declaredUnits : 0;
    if (pages) {
      const match = pages.match(/^(\d+)(?:-(\d+))?$/);
      if (!match) throw new Error("pages must be a number or range such as 5-9");
      const start = Number(match[1]);
      const end = Number(match[2] ?? match[1]);
      if (start < 1 || end < start || end - start > 100) throw new Error("Invalid or excessive page/slide range");
      const units = document.content.split(/(?=^## (?:Page|Slide) \d+)/gm).filter((unit) => /^## (?:Page|Slide) (\d+)/.test(unit));
      totalUnits = totalUnits || units.reduce((maximum, unit) => Math.max(maximum, Number(unit.match(/^## (?:Page|Slide) (\d+)/)?.[1] ?? 0)), 0);
      if (totalUnits === 0) throw new Error("This file has no numbered PDF pages or PowerPoint slides");
      if (start > totalUnits || end > totalUnits) throw new Error(`Requested page/slide range ${pages} is out of range; this file has ${totalUnits} ${unitType === "slide" ? "slides" : "pages"}`);
      content = units.filter((unit) => {
        const number = Number(unit.match(/^## (?:Page|Slide) (\d+)/)?.[1]);
        return number >= start && number <= end;
      }).join("\n\n");
    }
    const course = this.database.getCourse(Number(row.course_id))!;
    const offset = Math.max(options.offset ?? 0, 0);
    const length = Math.min(Math.max(options.length ?? 12_000, 1), 50_000);
    return {
      fileId: row.id, documentId: document.id, course: course.code, name: row.name, mimeType: row.mime_type,
      sourceUrl: row.source_url, foundOnUrl: row.found_on_url,
      retrievedAt: document.retrievedAt, unreadableReason: row.unreadable_reason,
      pendingDownload: jsonParse<{ pendingDownload?: boolean }>(String(row.metadata_json), {}).pendingDownload ?? false,
      availableUnits: { type: unitType, total: totalUnits || 1 }, selectedUnits: pages ?? "all",
      range: { offset, returned: Math.min(length, Math.max(0, content.length - offset)), total: content.length },
      content: content.slice(offset, offset + length)
    };
  }

  upcomingDeadlines(options: { courses?: string[]; start?: string; end?: string } = {}): Array<Record<string, unknown>> {
    const start = options.start ? parseRelativeDate(options.start, this.config.timezone) : DateTime.now().toUTC().toISO()!;
    const end = options.end ? parseRelativeDate(options.end, this.config.timezone) : DateTime.fromISO(start).plus({ days: 14 }).toUTC().toISO()!;
    const args: Array<string | number> = [start, end];
    let courseClause = "";
    if (options.courses?.length) {
      courseClause = ` AND c.id IN (${placeholders(options.courses)})`;
      args.push(...this.database.courseIds(options.courses));
    }
    return (this.database.raw.prepare(`
      SELECT d.id,c.canvas_id,c.term,c.id AS course_id,c.code AS course_code,c.name AS course_name,d.title,d.due_at,d.date_text,d.source_type,d.confidence,d.url,d.extraction_method
      FROM visible_deadlines d JOIN courses c ON c.id=d.course_id
      WHERE d.due_at IS NOT NULL AND d.due_at >= ? AND d.due_at <= ?${courseClause}
      ORDER BY d.due_at
    `).all(...args) as Row[]).map((row) => ({ ...asObject(row), dueAtOslo: osloDateTime(String(row.due_at), this.config.timezone) }));
  }

  schedule(options: { courses?: string[]; start?: string; end?: string } = {}): Array<Record<string, unknown>> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (options.start) { clauses.push("s.starts_at >= ?"); args.push(parseRelativeDate(options.start, this.config.timezone)); }
    if (options.end) { clauses.push("s.starts_at <= ?"); args.push(parseRelativeDate(options.end, this.config.timezone)); }
    if (options.courses?.length) { clauses.push(`c.id IN (${placeholders(options.courses)})`); args.push(...this.database.courseIds(options.courses)); }
    return (this.database.raw.prepare(`
      SELECT s.id,c.canvas_id,c.term,c.id AS course_id,c.code AS course_code,d.title AS page_title,d.url,s.week,s.date_text,s.starts_at,s.topic,s.lecture,s.exercise,s.material,s.deadline_text
      FROM schedule_entries s JOIN courses c ON c.id=s.course_id JOIN documents d ON d.id=s.document_id
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY COALESCE(s.starts_at,'9999'),s.week
    `).all(...args) as Row[]).map((row) => ({ ...asObject(row), startsAtOslo: row.starts_at ? osloDateTime(String(row.starts_at), this.config.timezone) : null }));
  }

  recentChanges(since: string, courses: string[] = [], afterId = 0, limit = 50): Array<Record<string, unknown>> {
    const from = parseRelativeDate(since, this.config.timezone);
    const args: Array<string | number> = [from, afterId];
    const clause = courses.length ? ` AND c.id IN (${placeholders(courses)})` : "";
    args.push(...this.database.courseIds(courses));
    return (this.database.raw.prepare(`
      SELECT ch.id,c.canvas_id,c.term,c.id AS course_id,c.code AS course_code,ch.entity_type,ch.change_type,ch.title,ch.detected_at,ch.before_json,ch.after_json,
             COALESCE(d.kind,CASE WHEN fi.id IS NOT NULL THEN CASE WHEN fs.type='canvas' THEN 'canvas_file' ELSE 'website_file' END END) AS document_kind,COALESCE(
                d.url,
                fi.source_url,
                (SELECT html_url FROM assignments WHERE id=ch.entity_id),
               (SELECT html_url FROM announcements WHERE id=ch.entity_id),
               (SELECT html_url FROM discussions WHERE id=ch.entity_id),
               (SELECT url FROM deadlines WHERE id=ch.entity_id OR assignment_id=ch.entity_id)
             ) AS url
      FROM changes ch JOIN courses c ON c.id=ch.course_id LEFT JOIN documents d ON d.id=ch.document_id
      LEFT JOIN files fi ON fi.id=ch.entity_id LEFT JOIN sources fs ON fs.id=fi.source_id
      WHERE ch.change_type <> 'index_maintenance' AND ch.detected_at >= ? AND ch.id > ?${clause} ORDER BY ${afterId > 0 ? "ch.id ASC" : "ch.detected_at DESC"} LIMIT ?
    `).all(...args, Math.min(Math.max(limit, 1), 500)) as Row[]).map((row) => ({
      ...asObject(row),
      before: row.before_json ? publicChangeSnapshot(JSON.parse(String(row.before_json))) : null,
      after: row.after_json ? publicChangeSnapshot(JSON.parse(String(row.after_json))) : null,
      hashAlgorithm: "sha256",
      hashKind: row.entity_type === "file" ? "file_bytes" : row.entity_type === "document" ? "extracted_text" : "structured_fields",
      beforeJson: undefined,
      afterJson: undefined
    })).filter((change) => !isNoOpFileChange(change));
  }

  async briefing(options: { since?: string; markSeen?: boolean; limit?: number; offset?: number } = {}): Promise<Record<string, unknown>> {
    const generatedAt = nowIso();
    const previousBriefing = this.database.getMeta("last_briefing_at");
    const previousChangeId = Number(this.database.getMeta("last_briefing_change_id") ?? 0);
    const since = options.since ? parseRelativeDate(options.since, this.config.timezone) : previousBriefing ?? DateTime.now().minus({ days: 7 }).toUTC().toISO()!;
    const rawChanges = !options.since && previousChangeId > 0
      ? this.recentChanges("1970-01-01T00:00:00Z", [], previousChangeId, 500)
      : this.recentChanges(since, [], 0, 500);
    const allChanges = classifyStudyChanges(rawChanges, new Date(generatedAt));
    const offset = Math.max(options.offset ?? 0, 0);
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
    const changes = allChanges.slice(offset, offset + limit);
    const upcoming = this.upcomingDeadlines({ start: generatedAt, end: DateTime.fromISO(generatedAt).plus({ days: 14 }).toISO()! });
    const monitoredCourses = this.selectCourses(this.database.listCourses(true));
    const staleBefore = Date.now() - 24 * 60 * 60_000;
    const history = canvasHistory(this.database);
    const coverage = monitoredCourses.map((course) => {
      const sources = this.database.listSources(course.id).filter((source) => this.sourceIsInScope(source));
      const documentCount = Number((this.database.raw.prepare("SELECT COUNT(*) AS count FROM documents WHERE course_id=? AND removed_at IS NULL").get(course.id) as Row).count);
      const freshness = history.forRecord(course, sources);
      const stale = !freshness.lastSynchronized || Date.parse(freshness.lastSynchronized) < staleBefore;
      return {
        course: course.code,
        name: course.name,
        selector: selector(course), term: course.term,
        state: course.state,
        sourceTypes: [...new Set(sources.map((source) => source.type))],
        sources: sources.length,
        documents: documentCount,
        ...freshness,
        stale
      };
    });
    const authState = this.database.getMeta("canvas_auth_state") ?? (hasBrowserProfile(this.paths) ? "profile_present_unchecked" : "not_logged_in");
    const warnings: SyncSummary["warnings"] = [...this.recentWarnings()];
    if (authState !== "authenticated") warnings.unshift({ source: "Canvas", message: canvasRecovery(authState) + " Indexed data is retained." });
    for (const item of coverage.filter(item => item.stale)) {
      warnings.push({ course: item.course, selector: item.selector, message: item.lastSynchronized
        ? "Course data is older than 24 hours." : "No recorded course content refresh yet." });
    }

    const byCourse = monitoredCourses.map((course) => ({
      selector: selector(course), term: course.term,
      course: course.code,
      changeCount: allChanges.filter((change) => change.courseId === course.id).length,
      criticalOrImportant: allChanges.filter((change) => change.courseId === course.id && change.severity !== "informational").length,
      next14Days: upcoming.filter((deadline) => deadline.courseId === course.id)
    })).filter((item) => item.changeCount || item.next14Days.length);
    const mandatoryCurrent = monitoredCourses.flatMap(course => this.database.listDocuments(course.id)
      .filter(document => !document.removedAt && ["ntnu_course_site", "ntnu_wiki", "canvas_page"].includes(document.kind))
      .flatMap(document => extractMandatoryActivities(document).map((activity): Record<string, unknown> => ({ ...activity, courseId: course.id, courseCode: course.code }))));
    const mandatoryActivities = [...mandatoryCurrent, ...changes.filter(change => change.mandatory && change.entityType !== "document")]
      .filter((item, index, values) => values.findIndex(candidate => `${candidate.courseId}|${String(candidate.title).toLocaleLowerCase("nb-NO").replace(/\s+/g, " ").trim()}` === `${item.courseId}|${String(item.title).toLocaleLowerCase("nb-NO").replace(/\s+/g, " ").trim()}`) === index)
      .slice(0, 25);
    const changeReference = (change: Record<string, unknown>) => ({
      id: change.id,
      courseCode: change.courseCode, canvasId: change.canvasId, term: change.term,
      entityType: change.entityType,
      changeType: change.changeType,
      severity: change.severity,
      title: change.title,
      dueAt: change.dueAt,
      deadlineDirection: change.deadlineDirection,
      detectedAt: change.detectedAt,
      url: change.url
    });
    const summary = {
      critical: allChanges.filter((change) => change.severity === "critical").length,
      important: allChanges.filter((change) => change.severity === "important").length,
      informational: allChanges.filter((change) => change.severity === "informational").length,
      next14Days: upcoming.length
    };
    if (options.markSeen ?? true) {
      this.database.setMeta("last_briefing_at", generatedAt);
      const newestChangeId = rawChanges.reduce((maximum, change) => Math.max(maximum, Number(change.id ?? 0)), previousChangeId);
      const databaseMaximum = Number((this.database.raw.prepare("SELECT COALESCE(MAX(id),0) AS id FROM changes").get() as Row).id);
      this.database.setMeta("last_briefing_change_id", String(Math.max(newestChangeId, databaseMaximum)));
    }
    return {
      generatedAt,
      since,
      cursorAdvanced: options.markSeen ?? true,
      pagination: { offset, limit, returned: changes.length, total: allChanges.length, hasMore: offset + changes.length < allChanges.length },
      summary,
      changes,
      assignments: upcoming.filter((deadline) => deadline.sourceType === "canvas_assignment"),
      deadlineChanges: changes.filter((change) => change.entityType === "deadline" || (change.entityType === "assignment" && change.changeType === "new" && change.dueAt)).map(changeReference),
      mandatoryActivities,
      announcements: changes.filter((change) => change.entityType === "announcement").map(changeReference),
      changedOrRemovedFilesAndPages: changes.filter((change) => ["file", "document"].includes(String(change.entityType))).map(changeReference),
      next14Days: upcoming,
      courses: byCourse,
      coverage,
      health: {
        canvasAuthentication: authState,
        lastCanvasRefresh: history.lastContentRefresh,
        canvasRefreshStatus: history.contentRefreshStatus,
        lastSuccessfulCanvasRefresh: this.database.getMeta("last_successful_canvas_sync"),
        activeSync: this.database.getRunningSync(),
        warnings
      },
      recovery: authState === "authenticated" ? [] : [canvasRecovery(authState)]
    };
  }

  async disableLegacyDailyTask(confirmed: boolean): Promise<Record<string, unknown>> {
    const status = await windowsDailyTaskStatus();
    if (!confirmed) return { ...status, removed: false, requiresConfirmation: true };
    return { ...await removeWindowsDailyTask(), requiresConfirmation: false };
  }

  findSources(query: string, courseIdentifier: string, limit = 10): Array<Record<string, unknown>> {
    const course = this.requireCourse(courseIdentifier);
    const maximum = Math.min(Math.max(limit, 1), 50);
    const scope = { courses: [selector(course)], limit: Math.min(maximum * 3, 100) };
    const hits: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    // A title can identify a useful document, but cannot substantiate a passage.
    // Keep distinct matching passages. Fill spare slots with new documents.
    for (const matchType of ["passage", "title"] as const) {
      const passage = matchType === "passage";
      const ranked = this.database.search(query, { ...scope, contentOnly: passage, titleOnly: !passage })
        .sort((a, b) => b.score - a.score || authorityRank(a.authority) - authorityRank(b.authority));
      for (const result of ranked) {
        if (!passage && seen.has(result.documentId)) continue;
        seen.add(result.documentId);
        hits.push({
          matchType, canvasId: course.canvasId, term: course.term,
          retrievedAt: result.retrievedAt, pendingDownload: result.pendingDownload, unreadableReason: result.unreadableReason,
          documentId: result.documentId, fileId: result.fileId, chunkId: passage ? result.chunkId : null,
          sourceType: result.sourceType, authority: result.authority, title: result.title,
          section: passage ? result.heading : null, locator: passage ? result.locator : null,
          url: result.url, score: result.score, snippet: passage ? result.snippet : result.title
        });
        if (hits.length === maximum) return hits;
      }
    }
    return hits;
  }
}

function authorityRank(authority: string): number {
  return ({ authoritative: 0, official_course_material: 1, informational: 2, external_reference: 3, unknown: 4 } as Record<string, number>)[authority] ?? 5;
}
