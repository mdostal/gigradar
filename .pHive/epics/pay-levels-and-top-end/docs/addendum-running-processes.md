# Design addendum: which GigRadar programs are really running (t-034)

Status: revised after the grill (grill-record-running-processes.md). Scale: small to medium, one story (plt-17), before plt-06.

## Goal
The owner, and the readiness check, can see every GigRadar program that is running now, and whether each runs
the current code. An older one is never hidden, and a stopped one is never called running.

## What happens today (read from the code on dev 2548d370)
- `process_runtime` has one row per role (`src/lib/store/schema.ts:1228`, role is the primary key).
- `registerCurrentProcess()` writes it once at start (`src/lib/status/code-freshness.ts`). Nothing renews or removes it.
- Several MCP servers run at the same time, one per client. Seen live: one from an old copy and one from the new copy.
  The newer start overwrites the older row, so the old one is unseen.
- A program that stopped leaves its row, and is later reported as "Running ... on older code".
- Readers: `get_source_health`, `get_status_summary`, the dashboard banner, `get_level_readiness` (`current-build`).

## Words
- **Copy**: one checkout or installed folder of GigRadar. A machine can have several that share one store.
- **Intended code**: the version and commit of the program that started last, in any copy. After a deploy or a
  rollback that is the build the owner just put in place.
- **Program**: a long-running one with a role: scheduler, dashboard, MCP server. Short jobs (`apply:drain`, `radar`,
  the watchdog, imports) load fresh code each time and are not tracked (V2).

## Approach
1. New table `process_instances`, one row per process: random id, role, copy id (a short hash of its folder, never the
   path), version, commit, start time, launch mode, packaged, pid, client name (MCP only), last sign of life. Additive.
2. The whole record, with the commit read at start, lives on `globalThis`, so every module copy in one process shares
   it (H4). The dashboard registers in `src/instrumentation.ts` at server start, never during a build (H5).
3. Only the real entry points start the sign of life: every 30 seconds, on a timer that does not keep the process
   alive. Functions that tests call start no timer (H7). It uses its own connection with a 50 ms wait, so a busy store
   costs at most that, and that beat is skipped (H6).
4. A reader counts a row as running when its sign of life is under 2 minutes old. A normal end removes the row. After a
   kill a program can be shown for up to 2 minutes; the text says "seen in the last 2 minutes" (H3).
5. A program is **on other code** when (a) its commit is not the intended code, or (b) its own copy on disk has moved
   since it started. Every reader uses this rule, also about itself, so an old MCP server names itself (U1).
6. The answering program always counts itself. With no other row the check says that it sees only itself; it never
   passes on an empty table (U2).
7. `current-build` fails when any running program is on other code. That is intended (U3): an old client can still send
   applications by old rules. `core.stale` in plt-07 is narrower: only the program that answers, by rule 5.
8. The message names role, client name, pid and start time, so the owner knows which window to restart (H10).
9. The old table stays for rollback. New code neither reads nor writes it: it cannot prove that a program from before
   this change is running or stopped (H1, H2). So the first deploy has one manual check: list the system's processes
   and end every GigRadar program that started before the deploy. That check is a LIVE criterion of plt-17.

## Accepted limits
- Programs from before this change stay unseen; the manual check covers them once.
- After a rollback to a build without this table, programs on the newer build are unseen by it (H9). The rollback
  note says: restart every client.
- A packaged app that reports no version cannot be told apart from another. Logged in triage (H8).
- A program that is frozen for over 2 minutes is not counted for that time; its next sign of life brings it back.

## Order (C1)
plt-17 depends on plt-02. plt-06 depends on plt-17.

## Not in scope
Restarting or stopping programs; watching board runs (plt-16); config keys (plt-06).
