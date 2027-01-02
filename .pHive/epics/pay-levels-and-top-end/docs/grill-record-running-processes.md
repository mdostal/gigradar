# Grill Record — pay-levels-and-top-end, addendum "running processes" (t-034 / plt-17)

**Source draft:** `.pHive/epics/pay-levels-and-top-end/docs/addendum-running-processes.md`
**CONTEXT.md substrate:** present
**inconsistency_risk_signals:** absent for this addendum (heuristic pass)
**round_number:** 1
**unresolved_count:** 16
**Generated:** 2026-12-28T06:37:37Z

Code checked: dev `2548d370`. Line numbers without a file name refer to the draft. "Tested" means run in a throwaway store on Linux with Node 24. "Read" means taken from the code only. Order within a category is by finding number, not by weight.

## Summary

- Vocabulary mismatches: 2 findings
- Hidden assumptions: 10 findings
- Unresolved tensions: 3 findings
- Convention violations: 1 finding
- Posture mismatches: clean

## Vocabulary mismatches

- **V1** — "The current code" has two meanings: the code the owner deployed (Goal), and the commit of the reader's own copy on disk (point 8).
  - Draft location: line 7 and line 31
  - Reference: `readCheckoutState()` reads git HEAD of the copy the reader was started from (`code-freshness.ts:69,224`)
  - Question for planner: Which one does the Goal promise, and which one does `current-build` report?

- **V2** — "Every GigRadar program" is wider than the three roles that register (`scheduler`, `dashboard`, `mcp`). `npm run apply:drain` claims queue rows and re-reads config per item, and `npm run radar`, the watchdog and the import job also open the store. None registers.
  - Draft location: lines 1 and 6
  - Reference: `src/lib/store/process-runtime.ts:4`, `src/lib/apply/drain-cli.ts:59`, `deploy/systemd/run.sh`
  - Question for planner: Does "every program" include these, above all the drain, which acts on levels? If not, where does the text say so?

## Hidden assumptions

- **H1** — The draft assumes the old table can show the programs from before this change. It keeps one row per role, so it can show at most one old MCP server, the one started last.
  - Draft location: lines 26-29
  - Evidence: seen live during this grill: two MCP servers from two copies on disk (`live-next`, started 13:05; `live-b`, started 23:08) hold the same store open. The later start has replaced the row of the earlier one. If both stay open through the plt-17 deploy, the older one has no row in either table.
  - Why this matters: this is the exact case of t-034, and it stays open for the first deploy, which is the one plt-06 depends on.
  - Question for planner: What makes the first activation safe when an old client can be in neither table?

- **H2** — The one-day rule for old rows assumes that the start time says something about whether a program still runs. It fails in both directions.
  - Draft location: lines 28-29
  - Too long: new code never writes the old table, so the rows of correctly stopped programs stay. After a deploy where everything was restarted, `current-build` and `ready` are false until a day after those old starts. There is nothing left to restart.
  - Too short: an old MCP client that has been open for more than a day gives no warning at all, though it still serves.
  - Question for planner: What may plt-06 and plt-07 do during that day, and what tells the owner about an old client older than a day?

- **H3** — "It removes its row on a normal exit" assumes that programs usually end in a way that runs exit code. No entry point has a signal handler of its own.
  - Draft location: line 21
  - Evidence (first four tested on `src/mcp/server.ts` with an exit listener, the rest read):

    | How it ends | Exit code runs? |
    |---|---|
    | MCP, client closes stdin | yes |
    | MCP by `npm run mcp` (tsx), SIGTERM or SIGINT to tsx | yes, codes 143 and 130 |
    | MCP by `run.sh mcp` (`node --import tsx`), SIGTERM, SIGINT or SIGHUP | **no** |
    | tsx start, SIGHUP to tsx | yes, through stdin closing; a scheduler has no such path (not tested) |
    | Dashboard, SIGTERM | only after open connections finish (`next` `start-server.js` `cleanup`) |
    | Dashboard and scheduler in `scripts/update.sh` | SIGKILL follows after 1 second |
    | Parent guard (Electron, Tauri) | yes, `process.exit(0)` |
    | Crash, SIGKILL, out of memory | no |

  - Why this matters: after a killed program, its row counts as running for up to 5 minutes. That is right after an update, when readiness is read. Line 7 says a stopped one is "never" called running.
  - Question for planner: Is a wrong "running" for up to 5 minutes accepted, and does the text say so? If signals are handled, who guarantees that the program still ends, and with the same exit code?

- **H4** — The draft puts only the id on `globalThis`. The start time, version, commit and timer live in the module, and each module copy has its own.
  - Draft location: line 24
  - Evidence: a live build contains two copies (`.next/server/chunks/6121.js` and `.next/server/app/api/health/route.js`), each with its own `loadedProcessByRole` map. Each reads git HEAD at its own first call. Tested: a process registers at the old commit, the checkout moves, a second copy registers. The warning goes from 1 to 0 while old code still runs.
  - Why this matters: two copies that share an id can overwrite one row with different commits, and an old dashboard then looks current.
  - Question for planner: Which facts belong to the process and which to the module, and which copy wins?

- **H5** — "Writes its row at start" is not true for the dashboard. It registers on the first page or `/api/health` request (`layout.tsx:69`, `api/health/route.ts:10`), and stores the commit on disk at that moment, not the commit that was built.
  - Draft location: line 20
  - Why this matters: a dashboard with no request yet is unseen. A checkout that was pulled but not rebuilt gives the new commit for old built code.
  - Question for planner: Is an unasked dashboard "running"? Does "runs the current code" mean the built code or the checkout?

- **H6** — "A busy store is skipped until the next beat" is not how the store behaves. The connection waits up to 5 seconds first, and the call is synchronous.
  - Draft location: line 34
  - Evidence: `DEFAULT_BUSY_TIMEOUT_MS = 5_000` (`db.ts:35`). Tested: a blocked insert fails after 5004 ms, with the event loop stopped.
  - Why this matters: each beat can freeze an MCP server, the scheduler or the dashboard for 5 seconds. A row delete during exit can hold up the exit just as long, so the client or updater may kill it.
  - Question for planner: What wait is acceptable for a beat, and for the exit?

- **H7** — The draft does not mention tests. `startScheduler()` registers the process, and several test files call it with the shared store and real timers.
  - Draft location: absent; `src/scheduler/index.ts:530`, `src/scheduler/__tests__/index.test.ts`, `weekly-review.test.ts`, `src/lib/apply/__tests__/pacing.test.ts`, `apply-loop.test.ts`
  - Why this matters: on a loaded host a file can last longer than 60 seconds. A beat after `closeDb()` would then reopen the default store, and the next test fails with "getDb() already holds a connection". `vitest.config.ts` describes that same failure. `now` is also injected, so a beat may write a fixed or invented time. An id on `globalThis` outlives `resetCodeFreshnessCache()`.
  - Question for planner: What ends the timer and clears the id between tests, and which clock does a beat use?

- **H8** — The draft assumes that version and commit are known in packaged mode.
  - Draft location: lines 18-19
  - Evidence (read, no packaged app was run): `src-tauri/src/lib.rs` sets none of `GIGRADAR_PACKAGED`, `GIGRADAR_TAURI` or `GIGRADAR_APP_VERSION`. The built server holds the absolute source path of the build machine as its root. On another machine the version is then `0.0.0`, with launch mode `terminal`. On the build machine it reads the source checkout instead. Electron sets none of these either; it is a normal `npm run start`, but its restart step names a terminal.
  - Why this matters: a packaged dashboard next to an MCP server from a checkout would warn for good, with a wrong restart step, and `current-build` could not pass. Two packaged versions would both be `0.0.0` and look equal.
  - Question for planner: Is packaged mode in the promise of line 7, and what does the reader say when a version is not known?

- **H9** — "The old table stays, for rollback" covers the schema only. An older build opens the store without a problem, but what it then reports is not described.
  - Draft location: lines 26-27
  - Evidence: after a rollback, an MCP client still on the new build writes only the new table, so the old build cannot see it. The old table still holds rows from before the upgrade until each role restarts, and the old build calls them "Running". After a second upgrade, rows written during the rollback start the one-day warning again.
  - Why this matters: plt-06 rolls back by removing its config keys, restarting clients and then deploying the older build. That order needs every client to be visible.
  - Question for planner: What should the owner trust during a rollback, and is a new-build client that stays open in that time acceptable?

- **H10** — The draft assumes that a pid tells the owner what to restart.
  - Draft location: line 30
  - Evidence: `process.pid` is the inner node process. The start chain is agent client, `npm run mcp`, tsx, node. The MCP step says "restart your MCP client", and the pid does not name that client. Point 7 names it only when a role has more than one process, so a single old client gets none. In a container the pid is not the host's pid, and a pid can be used again after an exit.
  - Question for planner: From a pid, how does the owner find the window or session to restart?

## Unresolved tensions

- **U1** — Each reader judges by its own copy, yet one shared answer is needed. Several copies use one store on this install.
  - Draft location: lines 6-7 and 31
  - Tension: the old copy's HEAD does not move, so its MCP server calls itself current and calls the new dashboard and scheduler "different", with a step to restart them. The new copy says the reverse. `different code` is honest wording, but `ready` and the restart step still take a side. A restart of the program that is already right changes nothing, so the warning never clears.
  - Also: in plt-07, `core.stale` comes from the same function. An old client that serves the batch from its own old copy would report `stale: false`.
  - Question for planner: When two copies disagree, which one is right, and what may the wrong one tell the agent to restart?

- **U2** — "An older one is never hidden" stands against "a process blocked for more than 5 minutes is not counted" and "rows expire".
  - Draft location: line 7 against lines 22, 35 and 36
  - Tension: a missing sign of life is read as "stopped", which is the reassuring side. Tested: with no rows at all, `hasWarnings` is false, so `current-build` passes. After a laptop wakes, all rows are out of date until the next beat, up to a minute later. An old client is unseen in that time and `ready` can be true. The same holds for a store that cannot be read, where the code falls back to this process only.
  - Question for planner: Is "not seen lately" a pass, a warning or an unknown, for the owner and for `ready`?

- **U3** — More rows make one shared warning flag much stricter, and four readers use that flag.
  - Draft location: lines 15 and 30
  - Tension: one idle old client in any window turns `ready` false and shows the banner on every page. For plt-07, `core.stale` comes from the same report, and the skill stops a run when it is true. The draft does not say whether one unrelated old client may stop all runs, or only an old client that serves the run.
  - Also open: `processes[]` has had one entry per role; the version-mismatch text lists `role=version` and would repeat a role; the banner builds its React key from kind and role (`code-freshness-banner.tsx:22`), so two old MCP rows share a key; and the old-table rows are not placed in or out of the mismatch check.
  - Question for planner: Which readers need "this process is old" and which need "some process is old"?

## Convention violations

- **C1** — The draft calls itself story plt-17, before plt-06, but the plan does not hold that order.
  - Draft location: line 3
  - Convention: order is held by `depends_on`. `epic.yaml` ends at plt-16, and plt-06 depends only on plt-05 (`epic.yaml:47`, `plt-06-queue-fills-by-level.yaml:8`). Every story also ends with a deploy and a live check, and the draft names no live proof.
  - Question for planner: What stops plt-06 from starting first, and which live observation shows that plt-17 works with two real MCP clients?

## Posture mismatches

Clean. The change is additive, holds no owner data, and leaves restarting to the owner.

## Notes

- Confirmed as written: one row per role; no renewal or removal; the overwrite between MCP servers; the reader list (no other reader in `src`, `scripts`, `plugins`, `t3` or `tests`); an extra table does not stop an older build from opening the store.
- Point 5: Next sets `NEXT_PHASE` during a build. No build was run here, so the claim that today's build registers a process is not tested. The draft does not say how a build is recognised.
- `plt-16` plans `last_seen_at` and a state "running" for agent runs, with 30 minutes of silence as "dead". The draft uses "last sign of life", "running" and 5 minutes for processes. Both will be shown to the same reader.
- Not tested: a sleeping laptop, macOS, Windows, a packaged app, and how each MCP client ends its server.

## Out of scope (this pass)

No solutions, no score, no gate, no order of work.

## Planner answers (2026-12-28)

All 16 are answered in the revised addendum: V1, V2 in "Words"; H1, H2 in point 9; H3 in 4; H4, H5 in 2; H6, H7 in 3;
H8, H9 in "Accepted limits"; H10 in 8; U1 in 5; U2 in 6; U3 in 7; C1 in "Order".
