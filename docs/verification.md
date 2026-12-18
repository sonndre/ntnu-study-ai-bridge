# Release verification

Repository owner @sonndre created NTNU Study AI Bridge, including v1.2.6, and used AI assistance to refine the implementation, review the code, expand the tests and update the documentation for this public edition.

## 1.3.2 briefing pagination

On `704c24b7` the first default page of a 26-change fixture returned 25 and reported more results. The next page returned zero because the first call had already saved the largest change ID in the database. The records were still present.

With 1.3.2 the same calls return 25 and 1, covering 26 distinct IDs. The next default call returns zero. A preview leaves all 26 available. The [stdio test](../scripts/test-mcp.mjs) exercises these calls on a temporary SQLite database and checks both the text and structured responses.

The [service tests](../tests/briefing.test.ts) also cover 503 visible changes across six pages, timestamp ties, skipped pages, retries, a server restart and two readers sharing a cursor. A higher-priority change inserted after page one appears in the next briefing.

## 1.3.1 regressions

| Synthetic check | 1.3.0 | 1.3.1 |
| --- | --- | --- |
| The Files listing returns 403 after a page is saved | No course time, immediately treated as stale | Partial with a timestamp and a visible warning. The page remains searchable. |
| Two offerings have the same code and prior incomplete runs | Neither has a full sync time | Each recovers its own partial time from completed history. Only the older offering is stale. |
| A word occurs only in the document title | Search found the document and source lookup missed it | Both tools identify the same document. Source lookup labels the title and leaves the passage ID empty. |

The [offline demo](../scripts/demo.mjs) checks these tool responses over stdio. The [history tests](../tests/course-selection.test.ts) exercise previous run records, missing permissions, a later disconnect and recovery. The [retrieval tests](../tests/find-sources.test.ts) check ranking and attribution across repeated codes.

## 1.3.0 baseline

The installed v1.2.6 extension contained compiled JavaScript and dependencies. All 37 installed JavaScript files matched the compiled output of @sonndre’s TypeScript project byte for byte. The public edition builds on that source code, the existing lockfile and the same MIT licence. A separate package name and data directory allow side-by-side evaluation.

## Reproduced with synthetic data

The baseline used the original handlers, SQLite and a simulated paginated response. Two Canvas IDs shared the name `Sample Flow` and code `ZZZ9999` with labels `Term 1` and `Term 2`. Neither had dates or indexed material. The old profile was opened again with the new CLI.

| Scenario | Observed in 1.2.6 | Current behaviour |
| --- | --- | --- |
| Fresh course list | Returned an empty list | Still a cache read. A separate roster tool checks Canvas or gives login guidance. |
| Discovery | A sync could request the paginated course list. The public tools offered no roster-only refresh. | `study_refresh_courses` and `courses --refresh` expose the roster independently. |
| Repeated code | Overview chose ID 1 | Reports both selectors. `ZZZ9999 @ Term 2` chooses ID 2. |
| Search by name | The overview rejected `Sample Flow`. Several filters compared codes directly. | Unique names resolve consistently. This duplicate name requires a term or selector. |
| Course freshness | Both rows were marked current and synchronized on discovery alone | New undated rows are unknown. Migration preserved both old IDs and cleared unsupported sync times. Legacy state is recalculated at the next successful refresh. |
| `study_find_sources` | Returned zero passages and made no further roster request | Remains a scoped local topic search. `study_suggest_sources` handles web candidates. |
| Public links | The code constructed an authoritative catalogue root for every course and inferred website roots from some Canvas links | Optional exact catalogue validation, evidence for suggestions and explicit confirmation before attachment |
| Single-course export | The changes query was unfiltered and calendar filtering used a code | Changes, events and documents use the selected course IDs. The export destination must be new. |

The regression tests cover more than the baseline exercise. [Canvas fixtures](../tests/canvas-refresh.test.ts) include opaque cursors, a failing second page, rollback, restricted courses and downloads. [Selection tests](../tests/course-selection.test.ts) cover collisions, renamed entries, old metadata, stale cache, manual sources and export boundaries. [Website fixtures](../tests/sources.test.ts) cover wrong codes, unsupported links and catalogue validation.

## Reproduce the checks

Run in a clean source directory with Windows and Node 24.

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run check
npm.cmd run package:mcp
```

The [workflow](../.github/workflows/check.yml) describes the clean build and package probe. The stdio tests check both SDK negotiation and a raw `2025-06-18` handshake. They list 22 tools and two resource templates, compare the tool names and version with the manifest and start three clients sharing a temporary home. The resilience test maps a synthetic website to loopback, feeds a malformed PDF followed by a valid one and exercises all four file and website sync flag combinations. The demo follows a second page of enrollments through to a cited passage.

### Probe the packaged entry yourself

```powershell
$bundle = Get-Item .\ntnu-study-ai-bridge-portfolio-1.3.2.mcpb
$probe = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("Study bridge " + [guid]::NewGuid()))
tar -xf $bundle.FullName -C $probe.FullName
$env:MCP_TEST_ENTRY = Join-Path $probe.FullName 'server/mcp-bootstrap.cjs'
try {
  node scripts/test-mcp.mjs
  node scripts/test-mcp-legacy.mjs
  node scripts/test-mcp-resilience.mjs
} finally {
  Remove-Item Env:MCP_TEST_ENTRY
}
```

The temporary directory contains an extracted application. It can be discarded after testing. The scripts create separate test homes. No test requires a Canvas account, access to coursework or a paid model.

## What the checks cannot prove

The tests cannot establish whether a particular enrollment is published, which semesters an institution exposes, whether a particular file host is permitted, or whether a desktop client will accept an unsigned local extension. Browser login, permissions and course-specific content remain environment-dependent. The demo and test evidence make no claim about real course counts, search accuracy or time saved.
