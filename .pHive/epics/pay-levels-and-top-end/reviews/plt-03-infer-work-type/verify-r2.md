# Verify evidence, plt-03 round 2

skill_invoked: skills/verify/SKILL.md
Head: 40941d9bc6ca829dc1debb7e62a249095e950156, against 2548d370. Covers REWORK 1 and the merge with plt-17.
All paths are from the repository root; `__tests__` files sit beside the code they test.
"Mutation" means: the protecting code was removed in a throwaway worktree and the named test failed.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: hourly gig with no stated type gets the contract level, with the pay-unit reason.
  Artifact: `src/lib/matching/priority-level.ts:49,106`; test `priority-level.test.ts:74`.
- **[supported]** AC-2: the stated type wins; without one "Fractional Lead" is `fractional`, also with yearly pay.
  Artifact: `src/lib/matching/engagement-type.ts:18-20`; test `engagement-type.test.ts:27`.
- **[supported]** AC-3: no gig in the grid loses its level or gets a lower one.
  Artifact: `priority-level.ts:62-64`; test `level-grid.test.ts:20`. All 6 x 312 recorded cells were computed again with the
  code of 2548d370 and are identical. Mutation: with the level code of round 1, all six sets fail.
  Random comparison, old code against new: 900,000 gigs with random groups, profiles and levels, each side with its own
  matched groups: 0 lost levels, 0 lower levels, 43,382 gained, 12,438 better. The same harness finds 2,966 lost and 843
  lower levels in 60,000 gigs with the round 1 code, so it can see the fault.
- **[supported]** AC-4: no gig in the grid goes from pass to reject.
  Artifact: `src/lib/matching/gate.ts:348-351`; test `gate-grid.test.ts:20`. All 7 x 900 cells computed again with 2548d370, identical.
  Same 900,000 random gigs: 0 pass to reject, 0 worse bands, 0 changed scores of gigs that passed before, and no new pass that
  called posted pay "not published".
- **[supported]** AC-5: an hourly gig below the hourly floor stays rejected beside a yearly profile that accepts contracts.
  Artifact: `gate.ts:325-332`; test `gate.test.ts:439`.
- **[supported]** AC-6: `hours-unknown` for monthly pay without hours, `unknown-type` for no type and no unit.
  Artifact: `priority-level.ts:54,112`; tests `priority-level.test.ts:91,102`.
  Limit, as in round 1: a monthly gig that every level skips for its known or guessed type gets `no-match`, which is the honest cause.
- **[supported]** AC-7: open gigs placed once at scheduler start, manual levels stay, counts stored, second start changes nothing.
  Artifact: `src/scheduler/index.ts:989`, `src/lib/store/matching-rules.ts:53`; tests `scheduler/__tests__/index.test.ts:134`,
  `matching-rules.test.ts:40,63,76`. Also run on a store of 3,000 invented gigs written by the code of 2548d370: 0 lost or lower
  levels, 0 lost groups, 729 gained, 37 better; the second call did nothing.
- **[supported]** AC-8: the pay ask is the same for flagged and unflagged gigs.
  Artifact: `src/lib/apply/pay.ts` is not in the diff; test `pay.test.ts:26`.
- **[supported]** AC-9: `npm test`, `npm run typecheck`, `npm run eval:apply` pass. See Command/Test Results.
- **[absent]** AC-10 LIVE: needs a deploy.

### REWORK 1
- **[supported]** F1: a level passes on the guess or on the rule used before; order unchanged; the reason names the type that made it fit;
  a stated type and a source default work as before.
  Artifact: `priority-level.ts:47-52,62-64,106`; tests `level-grid.test.ts:20`, `priority-level.test.ts:111,132`. Mutation: dropping the
  source default from the old rule fails four tests. Random run: 0 reasons that name a type the winning level does not
  accept, 0 changes for gigs with a stated type.
- **[supported]** F2: no issue when another program did the run; a later check clears an open one.
  Artifact: `matching-rules.ts:28,57-60,97`; tests `matching-rules.test.ts:159,167`. Mutation: both fail when their line is removed.
  Two real processes, lock held 6 s: no issue. Held 9 s, so the work was not done yet when the wait ended: one issue, cleared by the next check.
- **[supported]** F3: `fullConfig` is tested in the three other callers.
  Artifact: `runner.test.ts:618`, `ops-tools.test.ts:281`, `issues/__tests__/actions.test.ts:98`. Mutation: each fails.
- **[supported]** F4: the run counts the same gigs as readiness.
  Artifact: `matching-rules.ts:66`, same rule as `closedGigReason()`; test `matching-rules.test.ts:125`. Mutation: fails.
- **[supported]** F5: the gate grid fails when guessed profiles replace the normal ones.
  Artifact: `fixtures/gate-grid.ts:41`. Mutation: the set "stricter yearly for part-time work" fails.
- **[supported]** F6: test for the version check under the lock.
  Artifact: `matching-rules.ts:63`; test `matching-rules.test.ts:147`. Mutation: fails. Four processes at once: one ran, three did nothing.

### DO items that no criterion covers
- **[supported]** Order of the bases, whole words, title only, flagged yearly unit gives no type. Artifact: `engagement-type.test.ts:15,33,41,45`.
- **[supported]** Reasons for title, source default and pay unit. Artifact: `priority-level.ts:46,49,52`; tests `priority-level.test.ts:47,74,82`.
- **[supported]** Label for `hours-unknown`. Artifact: `platformLevelChart.js`; test in `app-components.test.ts`.
- **[supported]** Added profiles only for a title or hourly guess, with comparable or no posted pay. Artifact: `gate.ts:325-332`; tests in `gate.test.ts:431`.
- **[supported]** Version table, one transaction, groups matched as `setCompAnomaly()` does. Artifact: `schema.ts:823`, `matching-rules.ts:62`, `gigs.ts:833`.
- **[supported]** Called at the start of `runRadar()`. Artifact: `runner.ts:308`; test `runner.test.ts:671`.
- **[supported]** A failure raises one issue and stops nothing. Artifact: `matching-rules.test.ts:100`, `runner.test.ts:684`.
- **[supported]** Readiness check `rules-current` and the last counts. Artifact: `level-readiness.ts:42,136`; test `level-readiness.test.ts:188`.
- **[supported]** Duration and number of gigs are logged. Artifact: `matching-rules.test.ts:118`.

### DO NOT items
- **[supported]** `effectiveEngagementType()` unchanged. Artifact: `gate.ts:294` is not in the diff.
- **[supported]** A guess is never stored as `employmentType`. Artifact: `matching-rules.test.ts:40`.
- **[supported]** Hourly pay is not converted to yearly pay. Artifact: `normalizeRate()` is not in the diff.
- **[supported]** Applied and archived gigs are not touched. Artifact: `matching-rules.ts:71`; test `matching-rules.test.ts:63`.
- **[supported]** Title-only imports are not placed. Artifact: `matching-rules.test.ts:88`.

### Fallback Claims
- **[supported]** A failed run leaves the store as it was. Artifact: `matching-rules.test.ts:100`.
- **[supported]** The merge with plt-17 lost nothing. Artifact: merge 2625cd69; against dev at 2cf997ed no line of `schema.ts` is removed and
  the plt-17 files (`code-freshness.ts`, `process-runtime.ts`, `instrumentation.ts`, the e2e test) are identical. `level-readiness.ts` and
  `docs/mcp-setup.md` hold both `rules-current` and the new `current-build` text. dev has not moved since.

### Command/Test Results
- **[supported]** `npm test`: exit 0, 5220 passed, 3 skipped, 415 files passed, 1 skipped.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.

## Summary
34 supported, 0 failed, 1 absent. Evidence only, no verdict.
