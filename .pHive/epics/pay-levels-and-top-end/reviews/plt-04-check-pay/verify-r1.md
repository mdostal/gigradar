# Verify evidence, plt-04 round 1

skill_invoked: skills/verify/SKILL.md
Pull request 710, head bf5b1d76be6434e32fc103a242a829adcecc65f7, against 1207f71d. No REWORK block and no earlier round.
All paths are from the repository root; `__tests__` files sit beside the code they test.
"Store test" means: an invented store with 26 gigs of every origin, filled and run with the code of 1207f71d (rules version 1),
match fields put back as in the live repair, then opened with this head. Every derived column was compared row by row after each step.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: without a description, group, tier, band and profiles stay and a newly matching group is added (rules run, pay correction).
  Artifact: `src/lib/store/gigs.ts:836,869`; tests `matching-rules.test.ts:223,232,238,245`, six of which fail when the text test is removed.
  Store test: no gig with a stored group list lost a group, a tier or a band in the rules run or in 8 pay corrections, except the one the AI check turned down.
  Limit: the tests use complete or wholly absent per-group fields. A null group list and an incomplete group map go wrong (review F2, F3).
- **[supported]** AC-2: a green gig without a description, four days old or queued, stays green; with one it is judged as before.
  Artifact: `src/lib/matching/tiering.ts:80`, `src/lib/store/maintenance.ts:101`, `src/lib/apply/pacing.ts:471`; tests `maintenance.test.ts:59,74`,
  `pacing.test.ts:362`. Each fails when its helper call is made to judge the text. Store test: 0 tiers lowered by either.
- **[supported]** AC-3: a gig with a description that no longer matches loses the match and is counted.
  Artifact: `src/lib/store/gigs.ts:869`; test `matching-rules.test.ts:251`.
- **[supported]** AC-4: the employer's range decides level, order and ask; the next board scan keeps it.
  Artifact: `src/mcp/tools/gigs.ts:476`, `src/lib/apply/runner.ts:372`; test `comp-anomaly.test.ts:163` runs a real second scan with a changed board range.
- **[supported]** AC-5: 400,000 a year with "Salaried, not an hourly role" is not flagged. Artifact: `comp-detection.ts:23`; test `comp-detection.test.ts:34`.
- **[supported]** AC-6: 150 a year with "$150 per hour" is flagged. Artifact: test `comp-detection.test.ts:43`.
  Limit: such a gig is also below 20,000 a year; the lines after it prove the text trigger alone.
- **[supported]** AC-7: 1,400 an hour and 90,000 a month are not flagged; 180,000,000 a year is. Artifact: test `comp-detection.test.ts:9`.
- **[supported]** AC-8: a flagged gig is first in its level and below higher levels. Artifact: `queue-ranking.ts:22`; test `queue.test.ts:825`, batch and claims.
- **[supported]** AC-9: `auto` refuses nothing for the pay, and the reasons say pay unknown. Artifact: `autofire.ts:622`; test `submit-policy.test.ts:145,155`.
- **[supported]** AC-10: no ask from a flagged figure. Artifact: `normalizeRate()` unchanged; tests `comp-anomaly.test.ts:137`, `pay.test.ts:17`; 13 tests fail without the guard.
  Limit: it holds only while the gig is flagged. See the absent claim on day rates below, and review F1.
- **[supported]** AC-11: a correction sets the level at once; a manual level stays. Artifact: `gigs.ts:1202`; test `comp-anomaly.test.ts:148`.
- **[supported]** AC-12: `npm test`, `npm run typecheck`, `npm run eval:apply` pass. See Command/Test Results.
- **[absent]** AC-13 LIVE: needs a deploy.

### DO items
- **[supported]** Default limits, `apply.payCheck` overrides, two new triggers, old name readable. Artifact: `comp-detection.ts:9,32`, `schema.ts:451`, `types.ts:1239`; test `comp-detection.test.ts:26`.
  Limit: no test proves that a scan (`runner.ts:376`) or the maintenance sweep (`maintenance.ts:132`) passes the limits; both survive removal (review F5).
- **[failed]** Text test: flag when the gig's own figure is directly followed by another unit.
  Artifact: `comp-detection.ts:12-16` knows hour, month and year only. A gig stored at 1,200 an hour with "$1,200/day" or "$1,200 per week" gets no flag, and its ask is 1,200 an hour (review F1).
- **[supported]** Placement on the posted figure, reason text, helper that ignores the flag. Artifact: `priority-level.ts:31,93-124`; test `priority-level.test.ts:47`.
- **[supported]** Rank element after the level. Artifact: `queue-ranking.ts:22`.
- **[supported]** Decision note, in passing decisions and dry runs. Artifact: `autofire.ts:622`; test `submit-policy.test.ts:155`.
- **[supported]** Level set again in `setCompAnomaly()` unless manual. Artifact: `gigs.ts:1202`.
- **[supported]** `readFrom: "employer"`, board range kept beside it. Artifact: `gigs.ts:476` (tools); test `comp-anomaly.test.ts:163,185,198`.
- **[supported]** Version 2; stale heuristic flags cleared, owner and model flags kept. Artifact: `matching-rules.ts:14,92`; test `matching-rules.test.ts:182`.
- **[supported]** Apply skill step. Artifact: `.claude/skills/gigradar-apply/SKILL.md:59`.
- **[supported]** Only-add rule in `rematchGroups()`, flat fields, `confirmed: false` still removes. Artifact: `gigs.ts:836-900`; test `matching-rules.test.ts:251`.
- **[supported]** One shared tier helper in the rules run, maintenance and queue re-score. Artifact: `tiering.ts:80`.
- **[failed]** No other write of tier, matched groups or profiles from a stored gig skips the helper.
  Artifact: a scan does. `runner.ts:386` and the update at `store/gigs.ts:386` replace the stored match by a title-only one. The pull request says so and calls it out of scope (review F4).
- **[supported]** Counts stored and shown in readiness. Artifact: `matching-rules.ts:46-55,112`, `status/level-readiness.ts:136`; tests `matching-rules.test.ts:182,223`.

### DO NOT items
- **[supported]** No refusal, hold, setting or skip for check pay. Artifact: `autofire.ts:619-632`.
- **[supported]** No ask, market figure or scale newly built from a flagged figure. Artifact: `pay.ts` and `posted-pay.ts` are not in the diff.
- **[supported]** No figures in rule reasons. Artifact: `priority-level.ts:93-124`; the stored reasons in the store test held none.
- **[absent]** `apply.payCheck` not written to a live config early: a deploy step. The diff writes none.

### Fallback Claims
- **[supported]** Rollback: the code of 1207f71d opens the version 2 store, ignores the new columns and does not run its rules again.
  Artifact: store test. It does lower tiers again, see review F6.
- **[absent]** "255 flagged cells get a level or a better one": not counted again. The grid tests pass and no grid file is in the diff.

### Command/Test Results
- **[supported]** `npm test`: 416 files and 5265 tests passed, 3 skipped, exit 0.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[supported]** CI on this head: success.
- Code changed on purpose in a scratch copy: 10 of 12 faults were caught. The two that were not are in review F5.

## Summary
31 supported, 2 failed, 3 absent. Evidence only, no verdict.
