# Windows setup and privacy

## Install in a new directory

Use a Windows x64 machine with Node.js 24, npm and Chrome or Edge. The runtime range also permits Node 22.16 or later on the 22.x line, and Node 24 or newer. SQLite must include FTS5. The [Node 22.16 build configuration](https://github.com/nodejs/node/blob/v22.16.0/deps/sqlite/sqlite.gyp) enables it. Windows PowerShell and Windows DPAPI are needed for durable sign-in.

Extract the source ZIP into a short path such as `C:\dev`. Open PowerShell **in the folder containing package.json**.

```powershell
node --version
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run demo
node dist/cli.js status --offline
```

The demo builds the project and runs without keys. `status --offline` initializes the selected home. To set an explicit home in this shell before running the bridge, use the following.

```powershell
$env:NTNU_STUDY_AI_HOME = Join-Path $env:LOCALAPPDATA 'NTNUStudyAI-Portfolio'
```

The CLI also accepts `--home "D:\Study data\Portfolio"` before the command. If using another directory, set the same home in the host’s local server environment. Check `(Resolve-Path .\dist\mcp-entry.js).Path` for the stdio entry. The [README](../README.md#connect-a-local-host) shows a host configuration example. A desktop host may need an absolute path to `node.exe`. Use `(Get-Command node.exe).Source` to find it.

### Optional Windows extension

Run `npm.cmd run package:mcp` after a successful install on the same machine. It stages the compiled server and installs production dependencies from the populated npm cache with scripts disabled. It creates `ntnu-study-ai-bridge-portfolio-1.3.2.mcpb`. That **local runtime bundle** includes dependencies. Keep it outside a public source archive. If the cache has been cleared, repeat the clean install first.

A compatible desktop host can open the MCPB through its local extension installer. Review the manifest, runtime path and profile directory before enabling it. The package uses a distinct extension name and portfolio profile. Use either the bundle or the stdio entry. A host’s extension installer and embedded runtime can differ from an ordinary Node process.

## Upgrade and rollback

**From 1.3.0 or 1.3.1 to 1.3.2** wait for any active sync to finish and quit your host. Install the runtime in a separate directory and update only the entry path, keeping the same portfolio home. Restart and check `study_status`. All three versions use schema 8. Point the host back to the previous runtime to roll back.

Earlier versions could mark unseen briefing pages as read. The update keeps your current cursor. To revisit the affected dates, run `study_briefing` with an explicit `since`, such as `"7 days ago"`, on every page and follow `pagination.nextOffset`.

**From an earlier 1.2.x installation**

1. Leave the old program, its host entry and its home intact. Stop the old host before switching. Do not unpack a release over an installed extension or point two versions at the same browser profile.
2. For an existing setup, keep a private backup of the **whole closed home**, including any SQLite sidecars. Store it outside source control. For a first trial, leave it untouched and use the new empty home.
3. Run the demo. Then sign in with `node dist/cli.js login` and run `node dist/cli.js courses --refresh`. Select one course and start with `sync --course "canvas:202" --no-download-files --no-crawl-websites`, substituting its real selector.
4. Reattach any desired public roots by explicit course selector. Earlier configuration could bind a website to a bare code. Ambiguous entries now produce warnings and are skipped. Avoid copying browser profiles or token files between accounts.
5. For rollback, stop the portfolio server and re-enable the earlier host entry with its original home. Keep the new home separate. If a backup was used for migration, return to the untouched backup with the old program. There is no reverse database migration.

The schema upgrades on open. Version 8 replaces old roster-only sync timestamps with evidence from Canvas sources and marks website authority as informational. The database can contain absolute file references. Moving an old database alone can disconnect files or refer back to the old home. A fresh index is the simplest migration.

## Data and settings

`config.json` is created inside the home. Defaults use `https://canvas.ntnu.no` and `Europe/Oslo`. Review settings with the server closed and restart after changes.

| Setting | Default | Effect |
| --- | --- | --- |
| `currentCoursesOnly` | true | Apply `monitorCourseStates` when no course is specified |
| `monitorCourseStates` | current, upcoming, unknown | Undated enrollments stay visible. Older configurations keep their own selection. Add `unknown` to include them in bulk sync. |
| `downloadFiles` | true | Allow file retrieval in content sync. Set false to keep downloads off. |
| `maxDownloadBytes` | 134217728 | Per-file download limit. Parser caps still apply. |
| `crawlCourseWebsites` | true | Refresh configured, confirmed web sources during content sync |
| `websiteMaxDepth` / `websiteMaxPages` | 5 / 500 | Default bounds for newly attached roots. The catalogue uses one page. |
| `automaticSync` / `syncOnFirstClaudeLaunchEachDay` | false / false | Opt in to periodic or daily refresh |
| `notifyImportantChanges` | false | Opt in to daily notifications |

The dedicated browser profile and DPAPI-protected Canvas session are private. DPAPI protects the saved session blob for the current Windows user. It does not encrypt the SQLite database, downloads, logs, reports or exports. Use a separate home per account. `logout` removes that home’s browser profile and saved session. It leaves the index and other local files in place.

The optional scheduled task created by `install-daily-sync` belongs to this edition. The compatibility tool `study_disable_legacy_daily_task` targets only `NTNU Study AI Portfolio - daily sync` after confirmation. An older installation’s task is separate. Neither task is needed for ordinary use.

### Confirming a website

1. Call `study_suggest_sources` with a course selector. By default it checks local evidence only. Set `check_catalogue` to true to send the code to the NTNU catalogue.
2. Examine the suggested URL, linked document or catalogue, course code and academic year. If the page is correct, call `study_add_source` with `course`, `url` and `confirmed: true`. The equivalent CLI command is `node dist/cli.js source add --course "canvas:202" "<reviewed HTTPS URL>"`. CLI invocation counts as confirmation.
3. Run a content sync for that course. To stop refreshing a root, close the server and remove the matching item from its home’s `config.json`. Historical local rows and files remain available.

A new manual code creates a local-only course. Its state is unknown. Sync it by the returned local selector or an unambiguous code. If an enrollment with the same code appears later, both entries remain separate until you choose where to attach the source.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Empty list on a new home | Sign in and refresh. Verify the CLI and host use the same home. |
| Browser busy | Wait for `study_sync_status` or the visible login to finish. Avoid a second sync during login. |
| Expired login | Call `study_begin_login` and finish FEIDE in the browser. Never paste credentials into chat. |
| Disconnected or incomplete refresh | Check `refreshed`, `error`, `rosterStale` and `rosterCheckedAt`. Retry after restoring connectivity. `cached_only` is not proof of unenrollment. |
| A course is visible but has no results | Roster refresh only reads metadata. Run a targeted content sync, inspect its warnings and check Canvas access dates. |
| Recent partial sync and no complete time | Inspect the per-course warnings. HTTP 403 on Files can leave the index incomplete. The bridge checks directly referenced files through the [course-specific Canvas file endpoint](https://developerdocs.instructure.com/services/canvas/resources/files#method.files.api_show). A denied file stays unavailable. |
| Only the title matches | Read the returned document ID and verify the text. A title match provides no chunk or page citation. |
| Duplicate course code | Include previous terms and copy the exact `canvas:…` or `local:…` selector. A term can still have multiple sections. |
| No web candidates | Verify a public page manually. Robots restrictions, redirects, unsupported codes and missing year data can prevent verification. |
| PDF is unavailable | Inspect `unreadableReason` and `pendingDownload`. Scans may have no text. The bridge does not run OCR. |
| MCP fails to initialize | Verify the host’s Node version and absolute path. Reinstall from the lockfile and build. Keep stdout reserved for JSON-RPC. |
| Development build works but packaging fails | Use Windows, the same npm cache and the same architecture as the intended runtime. Reinstall with optional dependencies enabled. |
