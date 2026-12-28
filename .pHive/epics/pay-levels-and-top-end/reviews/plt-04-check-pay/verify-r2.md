# Verify evidence, plt-04 round 2

skill_invoked: skills/verify/SKILL.md
Pull request 710, head bd3ba3ca34c9444d62c7e55768ed6e470b8927e3, against 1207f71d. REWORK 1 and the round 1 findings are in scope.
All paths are from the repository root; `__tests__` files sit beside the code they test.
"Store test": 1,638 invented gigs, made of 22 shapes of match fields (complete, null list, empty list, missing or empty maps, missing flat values, deleted group, out of scope,
AI no), 7 kinds of pay, 3 titles, with, without and with blank text. Filled and flagged with the code of 1207f71d at rules version 1, then opened with this head and
compared row by row after the rules run, a second run, maintenance, the queue re-score and a pay confirmation on every gig.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: without a description, group, tier, band and profiles stay and a newly matching group is added.
  Artifact: `src/lib/store/gigs.ts:838,890`; tests `matching-rules.test.ts:226,235,241,248,267`. Store test, rules run and pay confirmation: no group in scope was lost and no tier lowered without text, except after an AI no.
  Limit: a stored null list, which means every group, shrinks to the added group. No test covers it (review R2-F2).
- **[supported]** AC-2: green without a description stays green in maintenance and the queue re-score.
  Artifact: `src/lib/matching/tiering.ts:80`; tests `maintenance.test.ts:59,74`, `pacing.test.ts:362`. Store test: 0 tiers lowered without text.
- **[supported]** AC-3: a described gig that no longer matches loses the match and is counted. Artifact: `src/lib/store/gigs.ts:884,902`; test `matching-rules.test.ts:292`.
- **[supported]** AC-4: the employer's range decides, and the next scan keeps it. Artifact: `src/lib/apply/runner.ts:372`; test `comp-anomaly.test.ts:188`.
- **[supported]** AC-5: "Salaried, not an hourly role" is not flagged. Artifact: test `comp-detection.test.ts:34`.
- **[supported]** AC-6: 150 a year with "$150 per hour" is flagged. Artifact: test `comp-detection.test.ts:43`.
- **[supported]** AC-7: "$1,200/day", "per week" after a range and "Monthly retainer:" before it are flagged with no ask; "$1,200 per hour" as well: not flagged.
  Artifact: `src/lib/matching/comp-detection.ts:57`; tests `comp-detection.test.ts:53,80`, `comp-anomaly.test.ts:149` (asserts the ask after a real scan).
  Limit: it proves those spellings, in a scan that carries the text (review R2-F1, R2-F3).
- **[supported]** AC-8: 1,400 an hour and 90,000 a month are not flagged, 180,000,000 a year is. Artifact: test `comp-detection.test.ts:9`.
- **[supported]** AC-9: a flagged gig is first in its level. Artifact: `src/lib/apply/queue-ranking.ts:22`; test `queue.test.ts:825`.
- **[supported]** AC-10: `auto` refuses nothing for the pay, and the reasons say pay unknown. Artifact: `src/lib/apply/autofire.ts:622`; test `submit-policy.test.ts:145,155,170`.
- **[supported]** AC-11: no ask from a flagged figure. Artifact: `normalizeRate()` unchanged; tests `comp-anomaly.test.ts:138,149`. It holds only while the flag is there.
- **[supported]** AC-12: a correction sets the level at once; a manual level stays. Artifact: test `comp-anomaly.test.ts:173`. Store test: no manual level changed.
- **[supported]** AC-13: the three commands pass. See Command/Test Results.
- **[absent]** AC-14 LIVE: needs a deploy.

### REWORK 1
- **[failed]** F1: the text test flags the gig's own figure with any other unit after it, its range, or up to three words before it; in doubt, flag.
  Artifact: `src/lib/matching/comp-detection.ts:20,37,57`. The forms in the tests work, but 134 of 412 invented spellings are missed, among them "$1,200 | per day" and
  "$1,200 paid weekly". Ten such gigs went from the ask 145 to 1,200 an hour in the rules run (review R2-F1).
- **[supported]** F1, last sentence: the rules run clears no flag that this test still raises. Artifact: `src/lib/store/matching-rules.ts:93`; test `matching-rules.test.ts:183`.
- **[supported]** F2: a null list stays null when nothing is added. Artifact: `src/lib/store/gigs.ts:855`; test `matching-rules.test.ts:254`, which fails without the change.
- **[supported]** F3: an added group does not hide the flat tier. Artifact: `src/lib/store/gigs.ts:844`; test `matching-rules.test.ts:267`, which fails without the change.
- **[supported]** F5: scan and sweep use the limits. Artifact: test `comp-anomaly.test.ts:160`, which fails when either call loses them.
- **[supported]** F6: rollback in the docs. Artifact: `docs/ARCHITECTURE.md:201`.
- **[supported]** F7: a group that is gone or out of scope is dropped. Artifact: `src/lib/store/gigs.ts:891`; test `matching-rules.test.ts:284`, which fails without the change.
- F4 is plt-18 and was not judged here, except for the pay flag (review R2-F3).

### DO NOT items
- **[supported]** No refusal, hold, setting or skip for check pay. Artifact: `src/lib/apply/autofire.ts:619-632`.
- **[supported]** No ask, market figure or scale built from a flagged figure. Artifact: `src/lib/apply/pay.ts` is not in the diff.
- **[supported]** No figures in rule reasons. Artifact: `src/lib/matching/priority-level.ts:93-124`.
- **[absent]** `apply.payCheck` not written to a live config early: a deploy step. The diff writes none.

### Command/Test Results
- **[supported]** `npm test`: 416 files and 5306 tests passed, 3 skipped, exit 0.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[absent]** CI on this head: cancelled after 15 minutes because no runner took the job. No step ran, so it says nothing about the code. It must run again before a merge.
- Seven faults made on purpose in a scratch copy (F1 before and own unit, F2, F3, F5 twice, F7): all seven were caught.

## Summary
25 supported, 1 failed, 3 absent. Evidence only, no verdict.
