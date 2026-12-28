# Verify evidence, plt-04 round 4

skill_invoked: skills/verify/SKILL.md
Pull request 710, head caec1bb5525961d5bceb3f0e005662b67338a840, against dev at c3558408. REWORK 3 and the round 3 findings are in focus.
All paths are from the repository root; `__tests__` files sit beside the code they test.
"Store test": 8,712 invented gigs, made of 24 shapes of match fields, 11 kinds of pay, 3 titles and 11 texts. Filled and flagged with the code of 1207f71d at rules version 1, then opened with this head
and with the round 3 head, and compared row by row after the rules run, a second run, maintenance, the queue re-score and a pay confirmation on every open gig that has pay.
It repeats the test of round 3 with one more text ("Pays $1,200. 5 years of experience."); the script was written again.

## Verify Evidence

### What changed since round 3
- **[supported]** Nothing but the merge of dev and REWORK 3. Artifact: commits fcece4ae (merge; it brings only two workflow files of plt-19) and caec1bb5 (`comp-detection.ts`, one paragraph of `docs/ARCHITECTURE.md`, three test files).
  The pull request's diff of round 3 and of now differ only in those five files.

### Acceptance Criteria
- **[supported]** AC-1: without a description, group, tier, band and profiles stay and a newly matching group is added. Artifact: `src/lib/store/gigs.ts:842`; tests `matching-rules.test.ts:228,269,284`. Store test: 0 violations, except after an AI no.
- **[supported]** AC-2: green without a description stays green in maintenance and the queue re-score. Artifact: `src/lib/matching/tiering.ts:80`; tests `maintenance.test.ts:74`, `pacing.test.ts:357`. Store test: 0 tiers lowered.
- **[supported]** AC-3: a described gig that no longer matches loses the match and is counted. Artifact: test `matching-rules.test.ts:317`.
- **[supported]** AC-4: the employer's range decides, and the next scan keeps it. Artifact: `src/lib/apply/runner.ts:372`; test `comp-anomaly.test.ts:188`.
- **[supported]** AC-5: "Salaried, not an hourly role" is not flagged. Artifact: test `comp-detection.test.ts:34`.
- **[supported]** AC-6: 150 a year with "$150 per hour" is flagged. Artifact: test `comp-detection.test.ts:43`.
- **[supported]** AC-7: "$1,200/day", "per week" after a range and "Monthly retainer:" before it are flagged with no ask; "$1,200 per hour" as well: not flagged. This failed in round 3.
  Artifact: tests `comp-detection.test.ts:53,115`, `comp-anomaly.test.ts:149`, now with a raw field that repeats the stored unit. Store test: 0 of 67 such gigs got an ask (round 3 head: 67).
- **[supported]** AC-8: the missed spellings of round 2 are flagged, in a check and in the rules run; "$1,200/hr" and no unit are not. Artifact: tests `comp-detection.test.ts:115,119`, `matching-rules.test.ts:183`.
- **[supported]** AC-9: 1,400 an hour and 90,000 a month are not flagged, 180,000,000 a year is. Artifact: test `comp-detection.test.ts:9`.
- **[supported]** AC-10: a flagged gig is first in its level. Artifact: `src/lib/apply/queue-ranking.ts:22`; test `queue.test.ts:825`.
- **[supported]** AC-11: `auto` refuses nothing for the pay, and the reasons say pay unknown. Artifact: `src/lib/apply/autofire.ts:622`; test `submit-policy.test.ts:145,155,170`.
- **[supported]** AC-12: no ask from a flagged figure. Artifact: `normalizeRate()` unchanged; tests `comp-anomaly.test.ts:138,149`.
- **[supported]** AC-13: a correction sets the level at once; a manual level stays. Artifact: test `comp-anomaly.test.ts:173`. Store test: no manual level changed.
- **[supported]** AC-14: the three commands pass. See Command/Test Results.
- **[absent]** AC-15 LIVE: needs a deploy.

### REWORK 3
- **[supported]** Any word or short form of another unit flags a high figure, unless the description ties the figure to its own unit.
  Artifact: `src/lib/matching/comp-detection.ts:38,137`; tests `comp-detection.test.ts:115,119`. Of 40,032 generated texts with "$1,200" and another unit, 0 were missed (round 3 head: 31,980). "5 years of experience" and "day-to-day" flag, as asked.
  Limit: a few rare forms are not in the word list, see review R4-F1.
- **[supported]** The title counts, and proves nothing. Artifact: `comp-detection.ts:144`; test `comp-detection.test.ts:135`.
- **[supported]** Monthly pay above 30,000 follows the same rule, "hourly" included. Artifact: tests `comp-detection.test.ts:119,142`.
- **[supported]** R3-F1: raw data proves nothing beside a description. Artifact: `comp-detection.ts:141`; test `comp-detection.test.ts:115`; 11 tests fail without it.
- **[supported]** R3-F1: without a description a raw unit counts for both sides. Artifact: `comp-detection.ts:90`; tests `comp-detection.test.ts:115,119`. Limit: a unit field that holds only a letter ("d") is not read (R4-F1).
- **[supported]** R3-F2: "$1,200 day", "by the day", "for one day", "(1 day)", "per on-site day" are flagged. Artifact: test `comp-detection.test.ts:115`. Store test: "$1,200 day" got an ask on 0 gigs (round 3 head: 66).
- **[supported]** R3-F3: linear time. Artifact: `comp-detection.ts:36,114`; test `comp-detection.test.ts:166`, which fails with the old pattern. 400,000 spaces take 3 ms; none of 10,890 other long inputs of 30,000 characters took over 250 ms.
- **[supported]** Below those figures nothing changes. Artifact: 160,272 generated cases at 200 an hour, 20,000 a month and 400,000 a year, with and without raw data, give the same result as the round 3 head.

### DO NOT items
- **[supported]** No refusal, hold, setting or skip for check pay. Artifact: `src/lib/apply/autofire.ts:619-632`, unchanged since round 3.
- **[supported]** No ask, market figure or scale built from a flagged figure. Artifact: `src/lib/apply/pay.ts` is not in the diff.
- **[supported]** No figures in rule reasons. Artifact: `src/lib/matching/priority-level.ts:93-124`.
- **[absent]** `apply.payCheck` not written to a live config early: a deploy step. The diff writes none.

### Command/Test Results
- **[supported]** `npm test`: passed on this head in CI (second attempt). Own run: 415 files and 5408 tests passed, 3 skipped, one failed, exit 1.
  `src/mcp/__tests__/career-graph-tools.test.ts` went over its 30 second limit on a very busy machine (load about 45). It is not in this diff. Alone it passed twice, in 5 and 10 seconds in all, and went over the limit once more.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[supported]** CI on this head (run 52326900126, Linux, second attempt): all steps passed, `npm test`, evals and end-to-end tests included.
  The first attempt had 5408 tests passed and one failed, `src/lib/status/__tests__/process-heartbeat.test.ts:126`. That test and its fixture came with plt-17 and are not in this diff. It passed six times out of six here (review R4-F2).
- Seven faults made on purpose in a scratch copy (raw data proves, no wide rule, title ignored, own unit with another on the line, old gap pattern, both constants): all seven were caught.

## Summary
30 supported, 0 failed, 2 absent. Evidence only, no verdict.
