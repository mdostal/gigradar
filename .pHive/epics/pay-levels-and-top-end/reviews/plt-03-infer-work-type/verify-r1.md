# Verify evidence, plt-03 round 1

skill_invoked: skills/verify/SKILL.md
Head: e536b5a513eb45c9e35170bfb27471d61dca61cc, against 2548d370. No REWORK block and no earlier round.
All paths are from the repository root; `__tests__` files sit beside the code they test.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: hourly gig with no stated type gets the contract level, with the pay-unit reason.
  Artifact: `src/lib/matching/priority-level.ts:50`; test `priority-level.test.ts:74`.
- **[supported]** AC-2: the stated type wins; without one "Fractional Lead" is `fractional`, also with yearly pay.
  Artifact: `src/lib/matching/engagement-type.ts:19-22`; test `engagement-type.test.ts:27`.
- **[supported]** AC-3: no gig in the grid goes from pass to reject.
  Artifact: `gate-grid.test.ts:20`. The baseline was recorded again in a throwaway worktree at 2548d370: all 6 x 900 cells
  are identical to the stored file. A separate run of 200,000 random gig and profile sets, old code against new, gave
  0 pass to reject, 0 worse bands, 0 changed scores of gigs that passed before, 5,554 new passes, and no new pass that
  called posted pay "not published".
  Limit: the grid alone does not notice a guess that replaces the normal profiles; `gate.test.ts` does (review F5).
- **[supported]** AC-4: an hourly gig below the hourly floor stays rejected beside a yearly profile that accepts contracts.
  Artifact: `src/lib/matching/gate.ts:325`; test `gate.test.ts:439`, which fails when the comparable-pay rule is removed.
- **[supported]** AC-5: `hours-unknown` for monthly pay without hours, `unknown-type` for no type and no unit.
  Artifact: `src/lib/matching/priority-level.ts:56,108`; tests `priority-level.test.ts:91,102`.
  Limit: a monthly gig without hours that every level skips for its known or guessed type gets `no-match`. The criterion's
  words cover that case too, but hours would not help such a gig, so `no-match` is the honest cause.
- **[supported]** AC-6: open gigs placed once at scheduler start, manual levels stay, counts stored, second start changes nothing.
  Artifact: `src/scheduler/index.ts:991`, `src/lib/store/matching-rules.ts:40`; tests `scheduler/__tests__/index.test.ts:134`,
  `matching-rules.test.ts:39,62,75`.
- **[supported]** AC-7: the pay ask is the same for flagged and unflagged gigs.
  Artifact: `src/lib/apply/pay.ts` is not in the diff; `pay.test.ts:26` passes unchanged on the code of 2548d370 too.
- **[supported]** AC-8: `npm test`, `npm run typecheck`, `npm run eval:apply` pass. See Command/Test Results.
- **[absent]** AC-9 LIVE: needs a deploy.

### DO items that no criterion covers
- **[supported]** Order of the bases, whole words, title only, flagged yearly unit gives no type. Artifact: `engagement-type.test.ts:15,33,41,45`.
- **[supported]** Reasons for title, source default and pay unit. Artifact: `priority-level.ts:15-19`; tests `priority-level.test.ts:47,74,82`.
- **[supported]** Label for `hours-unknown`. Artifact: `platformLevelChart.js:112`; test in `app-components.test.ts`.
- **[supported]** Added profiles only for a title or hourly guess, and only with comparable or no posted pay. Artifact: `gate.ts:325-332`; tests `gate.test.ts:446-468`.
- **[supported]** Version table, one transaction, groups matched as `setCompAnomaly()` does. Artifact: `schema.ts:823`, `matching-rules.ts:48`, `gigs.ts:833`; test `matching-rules.test.ts:39`.
- **[supported]** Called at the start of `runRadar()`. Artifact: `runner.ts:308`; test `runner.test.ts:662`.
- **[supported]** A failure raises one issue and stops nothing. Artifact: `matching-rules.test.ts:99`, `runner.test.ts:675`.
  Limit: the issue can stay open after another program did the run (review F2).
- **[supported]** Readiness check `rules-current` and the last counts. Artifact: `level-readiness.ts:42,125`; test `level-readiness.test.ts:177`.
- **[supported]** Duration and number of gigs are logged. Artifact: `matching-rules.test.ts:117`.

### DO NOT items
- **[supported]** `effectiveEngagementType()` unchanged. Artifact: `gate.ts:294` is not in the diff.
- **[supported]** A guess is never stored as `employmentType`. Artifact: `matching-rules.test.ts:39`.
- **[supported]** Hourly pay is not converted to yearly pay. Artifact: `normalizeRate()` is not in the diff.
- **[supported]** Applied and archived gigs are not touched. Artifact: `matching-rules.ts:56`; test `matching-rules.test.ts:62`.
- **[supported]** Title-only imports are not placed. Artifact: `matching-rules.test.ts:87`.

### Fallback Claims
- **[supported]** A run that dies halfway leaves nothing behind.
  Artifact: a process killed with SIGKILL during a run over 20,000 gigs left 0 gigs placed and no version row. A thrown error: `matching-rules.test.ts:99`.
- **[supported]** Programs that start together run it once.
  Artifact: 4 processes at the same moment, with 1,700 and with 6,000 gigs: one ran, three returned null, one version row.
  No test in the repository covers it (review F6).

### Command/Test Results
- **[supported]** `npm test`: exit 0, 5181 passed, 3 skipped, 411 files passed, 1 skipped.
  This is the second run. The first exited 1 on three vitest worker timeouts ("onTaskUpdate") on an overloaded machine: no
  test failed, but one file with 24 tests did not report, so it was not counted.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.

## Summary
27 supported, 0 failed, 1 absent. Evidence only, no verdict.
