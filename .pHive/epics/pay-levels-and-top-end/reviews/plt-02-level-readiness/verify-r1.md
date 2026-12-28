skill_invoked: skills/verify/SKILL.md

Story: plt-02-level-readiness, round 1 (PR 706). Commit checked: 15e9f85fed0158776443d9af9ec19732f99cb346.
The story has no REWORK section and there is no earlier round.
`lr.ts` stands for `src/lib/status/level-readiness.ts`, `lr.test` for `src/lib/status/__tests__/level-readiness.test.ts`.
"Mutation" means: the reviewer changed that line in a copy outside the repository, and a test went red. "Probe" means a throwaway test in the same copy. Both were deleted. All probe data was invented.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: Given an empty config, `ready` is false and `levels-configured` and `daily-target` fail, each with a setting name and a fix.
  Artifact: `lr.ts:34-38`, `lr.ts:49-53`; `lr.test:57` asserts both ids, both setting names and a non-empty fix. Mutations of either check fail.
- **[supported]** AC-2: Given everything in place, `ready` is true and no check fails.
  Artifact: `lr.ts:117`; `lr.test:71` asserts all eight ids in order with `ok: true`.
- **[supported]** AC-3: Given mode `manual` with no override, `eligible-levels` is ok.
  Artifact: `lr.ts:69-81`; `lr.test:89`, first of nine policies.
- **[supported]** AC-4: Given a config with thresholds and private floors, none of those figures appears in the serialized result.
  Artifact: `lr.test:160` (threshold, floor, high rate, hours, ceiling, target and cap figures over three policies; the checks hold no digit at all); over MCP in `src/mcp/__tests__/server.test.ts:719`. The texts are fixed strings that interpolate only mode names and restart steps. Limit: level ids are returned as written, so a figure that an owner puts in an id would show. `list_apply_batch` does the same.
- **[supported]** AC-5: Nothing in the store changes, and the tool is `READ_ONLY` in the annotations test.
  Artifact: `lr.test:177` compares every row of every table and `total_changes()`, also with unreadable stored reasons (mutation `readOnly: false` fails); `annotations.test.ts:137`; `apply.ts:89-94`.
- **[supported]** AC-6: `npm test` and `npm run typecheck` pass.
  Artifact: see Command/Test Results, with the note on the full run.
- **[absent]** AC-7: LIVE.
  Artifact: none; not deployed.

### DO items
- **[supported]** DO-1: The given types and signature. Artifact: `lr.ts:12-21`, `lr.ts:94`.
- **[supported]** DO-2: The eight checks; `ready` is true when every check is ok; `eligible-levels` applies only when the default mode or an override is `graduated` or `auto`. Artifact: `lr.ts:33-66`, `lr.ts:72-74`, `lr.ts:117`. With no policy it applies, because `resolveSubmitMode()` returns `graduated` then (`src/lib/apply/submit-policy.ts:68`).
- **[supported]** DO-3: A plain list of functions. Artifact: `lr.ts:33`.
- **[supported]** DO-4: `queued` counts rows in state `queued` or `deferred` whose gig is open. Artifact: `lr.ts:112-115`; `lr.test:103`, `lr.test:127`. Mutations (drop `deferred`, add `parked`, drop the closed rule) fail.
- **[supported]** DO-5: Registered with `READ_ONLY`, reading `peekRawConfig()`. Artifact: `src/mcp/tools/apply.ts:89-94`.
- **[supported]** DO-6: Docs and both test lists. Artifact: `docs/mcp-setup.md:172`, `annotations.test.ts:137`, `server.test.ts:173`.

### DO NOT items
- **[supported]** DO-NOT-1: No threshold, floor, target or pay figure is returned. Artifact: as AC-4.
- **[supported]** DO-NOT-2: Changes no setting and raises no issue. Artifact: as AC-5; the test waits a tick, so a late issue would show.
- **[supported]** DO-NOT-3: `src/mcp` does not import `src/app`. Artifact: the only new import in `apply.ts:20` is from `src/lib/status`.

### Fallback Claims
- **[supported]** No `submitPolicy` means `graduated`. Artifact: `lr.test:89`, last case; mutation to `manual` fails.
- **[supported]** An open gig without a stored cause counts as `unknown`. Artifact: `lr.ts:108`; `lr.test:103`.
- **[supported]** "By the same rule as the batch" for closed gigs. Artifact: `lr.test:127` compares with `peekOrderedApplyItems()`, and pins the one difference: a closed gig's row that needs a check.
- **[supported]** "The tool makes no network call." Artifact: `lr.ts:86` passes `includeRemote: false`. No test proves it: the tests run as a packaged build, where the remote is never asked, so the mutation `includeRemote: true` stays green.
- **[failed]** `current-build` ok means that no old process is serving (story context: "`evaluateCodeFreshness()` already detects that last case").
  Artifact: probe. One old MCP process: the check fails. The same old process, then a current one that starts later: `ready: true`. `process_runtime` has one row per role (`src/lib/store/process-runtime.ts:57`). See R1-F1 in review-r1.yaml.

### Command/Test Results
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[supported]** `npm test`: no test failed. The full run (3 workers, busy machine) ended in exit 1: 407 files passed, 1 skipped, 5106 tests passed, 3 skipped, and a worker timeout ("onTaskUpdate") left `src/mcp/__tests__/ops-tools.test.ts` unfinished. That file passed on its own (24 tests, exit 0). It is the same timeout, in the same file, as in plt-15. CI on the same commit passed.

## Summary
22 supported, 1 failed, 1 absent — evidence only, no verdict.
