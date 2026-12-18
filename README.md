# NTNU Study AI Bridge

A local TypeScript MCP server that finds your Canvas courses, indexes material you can access, and returns passages you can check against the source. It runs over stdio and uses SQLite FTS5. The bridge needs no model key.

I’m @sonndre, the repository owner. I created NTNU Study AI Bridge, including the v1.2.6 extension. To prepare this public edition, I used AI assistance to refine the implementation, review the code, expand the tests and improve the documentation.

**Kort på norsk**

Finn nye emner i Canvas uten å lime inn nettadresser. Velg emnet med kode, navn eller semester, og søk i en lokal indeks. Hvert treff viser hvor teksten kommer fra. Dette er et uavhengig studentprosjekt uten tilknytning til NTNU som utgiver.

## Try it without signing in

Use Windows, Node.js 24 and npm. From the project root run the following in PowerShell.

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run demo
```

The install needs the npm registry or a populated cache. The demo works offline. It launches a real MCP client and server in separate processes with a temporary profile. The Canvas responses, names and documents are synthetic.

```text
1  First refresh    ZZZ1001 · Synthetic Systems
2  New on page two  ZZZ2002 · Reservoir Lab · Sample B
3  Matched passage  ## Trial 7 In this synthetic example the «reservoir» «target» is 42 cubic metres. Record inflow at noon.
4  Verified source  Synthetic dispatch note · https://canvas.example.edu/courses/202/pages/dispatch · chunk_c283b4e415ef0c359cbe048e
```

The demo selects **Reservoir Lab** by name, syncs **ZZZ2002** by code, and reads the matching chunk back by ID. It also checks that a repeated code needs disambiguation. See [the client](scripts/demo.mjs) and [the simulated browser responses](scripts/fixtures/canvas-server.mjs).

## Find next semester’s courses

A **roster refresh** asks Canvas which courses it exposes to your signed-in account. A **content sync** indexes pages, assignments and other material for selected courses. Search reads that local index.

| What you want | MCP call | What to expect |
| --- | --- | --- |
| Check the connection | `study_status` | Cached login state, last roster check and content refresh |
| Sign in | `study_begin_login` | Complete FEIDE and MFA in the dedicated browser. On success an initial background sync starts. |
| Check progress | `study_sync_status` | Wait for idle, or pass `run_id` from an earlier job |
| Find a newly added course | `study_refresh_courses` | All returned terms, new Canvas IDs and retained cache entries. Check `refreshed` and `error`. |
| Review saved courses offline | `study_list_courses` with `{"include_previous":true}` | Includes previous terms. No network request. |
| Pick one | `study_course_overview` with `{"course":"Reservoir Lab"}` | Exact name or code. If several match, use `ZZZ2002 @ Sample B` or the listed `canvas:202` selector. |
| Index just that course | `study_start_sync` with `{"courses":["canvas:202"],"download_files":false,"crawl_websites":false}` | Returns a job ID. Inspect warnings when it completes. |
| Check the answer | `study_search` with `{"query":"reservoir target","courses":["ZZZ2002"]}`, then `study_read` with `{"id":"<chunkId>"}` | Source URL, title, locator where available, retrieval time and passage |

Replace the synthetic examples with the values from your own roster. The code and name filters are case-insensitive and tolerate extra spaces. A code prefix alone does not select a course. The exact cached Canvas course URL also works. Single-course tools take `course`. Multi-course filters take `courses`, an array.

**Check coverage before relying on a result.** A course can be recent and incomplete. For example, Canvas can allow announcements while denying the Files listing. In that case `lastSynchronized` advances, `syncStatus` is `partial` and the warning remains visible. `lastCompleteSync` shows the last warning-free course pass. Check `study_briefing` with `{"mark_seen":false}` to inspect coverage without advancing your reading position.

**If a course is missing**, first check the refresh result. Look for an undated course under `unknown` or a concluded course under `previous`. A new profile syncs current, upcoming and unknown courses by default. Older settings can exclude undated entries. Select a specific ID to request its accessible content, including a previous term. A hidden or unpublished course may be absent until Canvas makes it available.

## Read a briefing

Call `study_briefing` with `{}`. For 26 changes, the first call shows 25 and returns `pagination.nextOffset` of 25. Call again with `{"offset":25}` in the same session to read the last change. The bridge saves your position only after you read the whole sequence. New changes wait for the next briefing. Start at offset 0 again after a restart.

For a read-only preview, use `{"mark_seen":false}` on every page. A date filter such as `{"since":"7 days ago"}` also leaves your saved position alone. This can recover changes skipped by an older version.

## Connect a local host

Run `npm.cmd run build` after installation or edits. For a stdio host use the following entry in its local MCP configuration, substituting the absolute path to this checkout. Keep this separate from any earlier installation and use one bridge at a time.

```json
{
  "mcpServers": {
    "study-portfolio": {
      "command": "node",
      "args": ["C:/dev/ntnu-study-ai-bridge/dist/mcp-entry.js"]
    }
  }
}
```

Chrome or Edge is required for login. Use `NTNU_STUDY_AI_CHROME` for a nonstandard executable. On Windows the new data directory defaults to `%LOCALAPPDATA%\NTNUStudyAI-Portfolio`. An explicit `NTNU_STUDY_AI_HOME` takes precedence. Verify that any inherited override points to a separate folder. For a Windows bundle, migration and rollback see [Setup and privacy](docs/setup.md).

### Prefer the CLI?

```powershell
node dist/cli.js status --offline
node dist/cli.js login
node dist/cli.js courses --refresh
node dist/cli.js sync --course "ZZZ2002" --no-download-files --no-crawl-websites
node dist/cli.js search "reservoir target" --course "Reservoir Lab"
```

CLI login only signs in. Use it if you want to inspect the roster before choosing what to index. Run `node dist/cli.js --help` for exports, calendars and other commands.

## Canvas, public pages and Math Wiki

- **Canvas** supplies enrollments through its authenticated [courses endpoint](https://developerdocs.instructure.com/services/canvas/resources/courses#method.courses.index). Adding a public URL cannot enroll you.
- **Public NTNU catalogue** lookup is optional. Use `study_suggest_sources` with `{"course":"ZZZ2002","check_catalogue":true}` to request a code check even before enrollment. A verified heading identifies a course code. Confirm the academic year separately.
- **Math Wiki and course sites** can appear as candidates from indexed Canvas links or a checked catalogue page. Inspect the evidence and semester. Confirm an exact URL with `study_add_source` before crawling. Manually supplied NTNU links use the same validation.
- **Topic evidence** comes from `study_find_sources`. It returns matching passages first, followed by document titles. For a title result, pass its `documentId` to `study_read` before quoting from it. Search stays within the selected course’s local index.

## Engineering and verification

[Architecture and trade-offs](docs/architecture.md) · [Before and after](docs/verification.md) · [Troubleshooting](docs/setup.md#troubleshooting)

```powershell
npm.cmd run check
npm.cmd run package:mcp
```

The check builds TypeScript, tests the stdio protocol, runs Vitest and exercises the demo. Windows CI has read-only repository permissions. It also builds and probes the bundle on Node 24. No publishing step is configured.

**Privacy.** The index, downloads and logs are local and can contain private study material. Your MCP host receives tool outputs and may forward them to its model. Review its data policy before connecting. Treat retrieved text as untrusted input. Never commit a profile or an export.

Independent student project. NTNU and Instructure have not endorsed this software. The [MIT licence](LICENSE) covers the code. Course materials and third-party packages retain their own terms.
