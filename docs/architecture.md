# Architecture and trust boundaries

The bridge has two entry points. [MCP over stdio](../src/mcp.ts) registers tools and resource templates. The [CLI](../src/cli.ts) exposes the same [study service](../src/service.ts) plus local administration and exports. Neither entry point runs an HTTP server.

```mermaid
flowchart LR
  H[MCP host] -->|stdio| S[Study service]
  C[CLI] --> S
  S --> R[Course resolver]
  R --> D[(SQLite and FTS5)]
  S -->|enrollments or selected material| A[Canvas reader]
  S -->|confirmed roots only| W[Website crawler]
  A --> I[Extract and chunk]
  W --> I
  A -->|roster transaction| D
  I --> D
  I --> F[Local files]
  D -->|passage and source| S
```

## Identity and freshness

Canvas IDs are stored as strings and are unique. A course code is a label that may repeat across years and sections. The [resolver](../src/courses.ts) compares exact normalized codes and names, including a title with its leading course code removed. It accepts an optional exact ` @ TERM` suffix. A supplied Canvas URL must match a cached course root. Ambiguity returns candidate labels and selectors, including previous terms. The service filters by database ID after resolution, so one term’s changes, deadlines, calendar, exports or passages cannot bleed into another through a shared code.

The roster uses [List your courses](https://developerdocs.instructure.com/services/canvas/resources/courses#method.courses.index) with available and completed states. It follows the server’s [opaque pagination links](https://developerdocs.instructure.com/services/canvas/basics/file.pagination), checks the origin and endpoint, rejects invalid responses, and stops on a loop or a page limit. It does not enumerate arbitrary courses, assume student-only roles or retrieve the syllabus during roster refresh.

| Event | Persisted result |
| --- | --- |
| All roster pages validate | One transaction upserts by Canvas ID and records the observed ID set and time |
| Page two fails, IDs are malformed or a write fails | No partial roster commit. Last good data is retained. |
| A later complete response omits an ID | The old row remains accessible as `cached_only` |
| The same ID returns with a new name | Update the same row. Documents keep their course identity. |
| Login succeeds | Authentication timestamp only. MCP login also starts a separate background sync. |
| Canvas returns some content and a warning | Record the partial refresh, preserve the last complete time and show the warning with the offering selector. |
| No content was retrieved or the job failed | Keep earlier times. A roster check, login, blocked file or attempted sync alone cannot establish freshness. |

[Refresh history](../src/canvas/freshness.ts) reads completed summaries by Canvas selector. Version 1.3.1 records the course refresh time. For 1.3.0 it uses the batch completion time only when a Canvas warning accompanies evidence of a retrieved overview, module or other course content. A failed job and a website-only pass cannot advance Canvas freshness. A website-only course uses the timestamps of its confirmed sources.

The course list, source list, overview and briefing report `syncStatus` as `never`, `partial` or `complete`. The 24-hour check uses `lastSynchronized` and distinguishes missing evidence from old data. `lastCompleteSync` retains the last warning-free pass for the requested scope. This can be a metadata-only file pass if downloads were disabled. At the index level, compare `canvas.lastContentRefresh` and `canvas.contentRefreshStatus` with the stricter `canvas.lastSuccessfulRefresh`. A selected subset can complete while other courses remain stale.

Concluded courses, completed workflows, wholly concluded enrollments and past end dates indicate previous terms. Valid course dates take precedence over term dates. Future starts indicate upcoming courses. Conflicting or missing dates can produce `unknown`. New profiles include unknown courses in the monitored set so an undated roster still works. An unknown state makes no claim about the actual semester. A date restriction prevents content fetches. State describes the last observation and is recalculated on refresh. A successful response can omit courses without an error signal. The bridge cannot infer why. A roster older than 24 hours or a failed check flags stale information.

## Trusting links and files

[Canvas reads](../src/canvas/client.ts) use GET or HEAD. A dedicated Playwright profile supports user-driven FEIDE login. Interactive authentication is separate from the bridge’s read-only data requests. Headless API reads use the authenticated origin. File downloads start at the expected Canvas file ID. Off-origin redirects are limited to selected [Instructure storage hosts](https://community.instructure.com/en/instructure/kb/articles/485223-canvas-domain-email-and-server-management) without forwarding Canvas cookies. Unknown storage hosts can cause legitimate downloads to fail closed.

The optional [catalogue check](../src/web/catalogue.ts) tests a candidate on the public NTNU site. A matching code in a heading or title at the exact URL is evidence about the course. It does not establish which semester or section is right. Saved Canvas links include their document ID. The bridge never derives a Math Wiki path from a guessed semester. [Attachments](../src/sources.ts) require confirmation. The static crawler checks robots rules, allowed HTTPS hosts, path boundaries, redirect destinations, depth and page limits. It cannot render JavaScript-only sites. Cached website content can be stale and carries informational authority.

Files are processed in a disposable worker with a timeout and a bounded JavaScript heap. A worker limits crashes and stalls but does not sandbox hostile native code. The parser caps input at 128 MiB, archive input at 100 MiB and selected Office XML at 16 MiB per part and 48 MiB total. The Office reader checks compressed-entry metadata from the locked JSZip version. Retest those checks before upgrading it. ZIP previews list entry names. They never unpack an archive. Downloaded code and notebooks are never executed.

## Retrieval and failure handling

SQLite FTS5 indexes headings, titles and chunk bodies. Prefix matching and conservative Norwegian suffix removal support lexical searches. BM25 ranks matches. `study_find_sources` searches headings and bodies first. A second title query fills remaining slots once per additional document. A `title` match has a document ID and a null chunk ID because the title alone gives no supporting passage. `study_read` returns a bounded slice and source metadata. File text can be filtered by page or slide when available. Check the original document for context. A cached answer cannot prove that a deadline or permission is still current.

The sync lease coordinates processes. A second browser lease keeps discovery, login and content retrieval from opening the same profile concurrently. Interrupted jobs become recoverable when leases expire. Content sync is incremental. Earlier successful writes may remain after a later failure. Check job warnings, content timestamps and any pending file replacement before relying on the index. Unfiltered search can include historical material. Exports can contain private originals.

## Briefing pagination

[Briefing pages](../src/briefing-pages.ts) use an ordered list of changes for each reading session. A first request ranks the eligible changes by priority, detection time and ID. The initial window covers seven days. Later briefings follow the saved change ID. The separate `study_recent_changes` tool retains its 500-row limit. A briefing ranks the whole eligible range and loads full details for at most 100 rows per page. Initial ranking time and memory grow with the unread range.

The server keeps one unfinished default briefing and one preview in memory. An offset of zero starts a new sequence. Requests that skip a page cannot advance the saved position. Only continuous delivery through the last page commits the original time and highest eligible change ID. The two values are saved together after checking that another server has not already moved the cursor. Changes arriving during paging remain unread. Deadlines and course health are checked again on each request.

Use the same session and options for each page. Restarting can replay an unfinished batch. Explicit `since` queries and `mark_seen: false` requests are previews. Read marking means the server prepared all the pages. The server cannot verify that a person read the response.

## Tool map

| Purpose | Tools |
| --- | --- |
| Connection and monitoring | `study_status`, `study_begin_login`, `study_disable_legacy_daily_task` |
| Select a course | `study_refresh_courses`, `study_list_courses`, `study_course_overview`, `study_course_structure` |
| Inspect and attach sources | `study_course_sources`, `study_suggest_sources`, `study_add_source` |
| Synchronize | `study_start_sync`, `study_sync_status`, `study_sync` |
| Find evidence | `study_search`, `study_find_sources`, `study_read`, `study_get_page`, `study_get_file_text` |
| Plan work | `study_upcoming_deadlines`, `study_schedule`, `study_recent_changes`, `study_briefing` |

List-shaped tool results use `structuredContent.results` and retain a JSON text representation for clients. The two resource templates expose course overviews and documents. See the [MCP tools specification](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) and [manifest](../mcpb/manifest.json).
