# Verify evidence, plt-17 round 1

skill_invoked: skills/verify/SKILL.md
PR 709, head f9252087273474e4358fb6b8dc7b5984def9ad73. No REWORK items and no earlier rounds.
Short names: CF = `src/lib/status/code-freshness.ts`; tests in `src/lib/status/__tests__/`: cf = `code-freshness.test.ts`, hb = `process-heartbeat.test.ts`, lr = `level-readiness.test.ts`.
"Probe" = run by the reviewer in a throwaway clone with its own store and child processes.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: two MCP servers on different commits, both listed, the first one on different code, also when it is asked.
  Artifact: CF:428-438; hb:200 (two real servers over stdio, both asked); cf:57.
- **[supported]** AC-2: the old copy's program does not tell the owner to restart the new one.
  Artifact: cf:70 (only the reader is blamed, one restart step); hb:200. Probe: when the own-copy condition is removed, three tests fail.
- **[supported]** AC-3: normal end and SIGTERM remove the row; a killed program is not listed after 2 minutes.
  Artifact: CF:355-371; hb:65 (node and tsx; stdin, SIGTERM, SIGINT; same exit code as without a heartbeat), hb:86. Probe: without the exit or the signal handlers, tests fail; a real `next start` ended by SIGTERM left no row.
- **[supported]** AC-4: the copy moved after the start, also with a second module copy.
  Artifact: CF:92, CF:301, CF:436; cf:94, cf:102; hb:200 moves a real commit. Probe: with a private symbol cf:102 fails; the banner of a real build named the dashboard after a commit moved.
- **[supported]** AC-5: rollback. Artifact: cf:88.
- **[supported]** AC-6: slept, then beats again. Artifact: cf:114, hb:100 (upsert after the row was deleted). A real sleep was not tested.
- **[supported]** AC-7: locked store, held up under 200 ms, next beat works.
  Artifact: hb:126 (lock held by a real process; best of three, so one slow beat would not fail it). Probe: 51 to 53 ms for each of eight beats, also when the connection had never opened; with a 5 s wait the test fails.
- **[supported]** AC-8: on an empty table `current-build` names only the program that answers and makes no claim about all.
  Artifact: `src/lib/status/level-readiness.ts:89-103`; lr:212. With its own row as the only one, the check passes and says that nothing is known about others. This fits the DO item and point 6 of the addendum.
- **[supported]** AC-9: `next build` writes no row; `next start` has one before the first page.
  Artifact: `src/instrumentation.ts:3-9`; `tests/e2e/running-programs.spec.ts:11` (run by the reviewer: passed). `instrumentation.test.ts` sets `NEXT_PHASE` itself, so it does not prove the build half. Probe: a real build with an insert trigger on the table logged nothing; `next start` and the standalone server each had one row before any request.
- **[supported]** AC-10: real MCP server over stdio: client name, only protocol messages, ends with stdin.
  Artifact: hb:200 (every stdout line is parsed; exit code 0); `src/mcp/server.ts:149`. Probe: without the client-name line the test fails.
- **[supported]** AC-11: older store gains the table and keeps its rows; older code still works.
  Artifact: `src/lib/store/__tests__/process-instances-migration.test.ts:34`. The older code is stood in for by its schema and its write statement, not by a real old build.
- **[supported]** AC-12: `npm test`, `npm run typecheck`, `npm run eval:apply` pass. Artifact: see commands.
- **[absent]** AC-13 LIVE: needs a deploy (activate step).

### DO NOT items
- **[supported]** No folder path, user name or command line stored by GigRadar itself. Artifact: CF:309-320; cf:42; hb:200 checks that the store folder is not in the text. A client that names itself by a bare home folder is the exception, review finding F2.
- **[supported]** Stops or restarts no program. Artifact: the only `process.kill` is CF:363, on its own pid with the signal it received.
- **[supported]** MCP server writes nothing else to stdout. Artifact: hb:200; no console call in the diff.
- **[supported]** No timer from code that tests call. Artifact: `startProcessHeartbeat` is called only at `src/mcp/server.ts:147`, `src/scheduler/index.ts:1094`, `src/instrumentation.ts:7`; cf:42.
- **[supported]** `checkout-behind` unchanged. Artifact: no changed line in `checkGitRemoteBehind()` or its warning; cf:136.

### Fallback Claims
- **[supported]** A failed beat is skipped without a log line. Artifact: CF:343-353; hb:126.
- **[supported]** A store that cannot be read leaves only the answering program, and the check does not pass. Artifact: CF:418-424, `level-readiness.ts:98`; lr:212 covers the same result through deleted rows, not through a read error.

### Command/Test Results
- **[supported]** `npm test`: 411 files passed, 1 skipped; 5155 tests passed, 3 skipped; exit 0.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[supported]** `npm run test:e2e -- running-programs`: 1 passed, exit 0. The rest of the e2e suite was not run.
- **[absent]** CI on this head: run 52248215753 ended as failed after 15 minutes because no macOS runner was assigned. No step ran, so there is no macOS or Node 22.12 result.

## Summary
23 supported, 0 failed, 2 absent (LIVE, CI). Evidence only, no verdict.
