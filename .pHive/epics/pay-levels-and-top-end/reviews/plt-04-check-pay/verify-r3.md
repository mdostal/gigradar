# Verify evidence, plt-04 round 3

skill_invoked: skills/verify/SKILL.md
Pull request 710, head 32a84d9275b260dedcfb3e592cfc8abd74a341ea, against 1207f71d. REWORK 2 and the round 2 findings are in focus.
All paths are from the repository root; `__tests__` files sit beside the code they test.
"Store test": 7,920 invented gigs, made of 24 shapes of match fields (complete, null list, empty list, missing or empty maps, missing flat values, deleted group, out of scope, AI no),
11 kinds of pay, 3 titles and 10 texts (none, blank, eight texts). Filled and flagged with the code of 1207f71d at rules version 1, then opened with this head and with the round 2 head, and compared
row by row after the rules run, a second run, maintenance, the queue re-score and a pay confirmation on every open gig that has pay. It is a new test: the script of round 2 was not kept.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: without a description, group, tier, band and profiles stay and a newly matching group is added.
  Artifact: `src/lib/store/gigs.ts:842`; tests `matching-rules.test.ts:227,236,242,249,268,283`. Store test: no group in scope lost, no tier lowered, no stored band or profile list replaced, except after an AI no.
- **[supported]** AC-2: green without a description stays green in maintenance and the queue re-score.
  Artifact: `src/lib/matching/tiering.ts:80`; tests `maintenance.test.ts:74`, `pacing.test.ts:357`. Store test: 0 tiers lowered without text.
- **[supported]** AC-3: a described gig that no longer matches loses the match and is counted. Artifact: test `matching-rules.test.ts:316`.
- **[supported]** AC-4: the employer's range decides, and the next scan keeps it. Artifact: `src/lib/apply/runner.ts:372`; test `comp-anomaly.test.ts:188`.
- **[supported]** AC-5: "Salaried, not an hourly role" is not flagged. Artifact: test `comp-detection.test.ts:34`.
- **[supported]** AC-6: 150 a year with "$150 per hour" is flagged. Artifact: test `comp-detection.test.ts:43`.
- **[failed]** AC-7: 1,200 an hour whose text says "$1,200/day" is flagged and no ask uses the figure.
  Artifact: `src/lib/matching/comp-detection.ts:85,137`. True without raw data (tests `comp-detection.test.ts:53`, `comp-anomaly.test.ts:149`). With a raw pay field that repeats the stored unit,
  for example {"cardRate":{"min":1200,"max":1200,"unit":"hour"}}, it is not flagged, the rules run clears the old flag and `postedAsk()` returns 1,200. The round 2 head kept that flag. No test covers it (review R3-F1).
- **[supported]** AC-8: the missed spellings of round 2 are flagged, in a check and in the rules run, with no ask; "$1,200/hr" and no unit are not flagged.
  Artifact: tests `comp-detection.test.ts:104,108`, `matching-rules.test.ts:183`, `comp-anomaly.test.ts:149`. Limit: two of the spellings are tested through to the ask, three more in the rules run (four with "$1,200/day").
- **[supported]** AC-9: 1,400 an hour and 90,000 a month are not flagged, 180,000,000 a year is. Artifact: test `comp-detection.test.ts:9`.
- **[supported]** AC-10: a flagged gig is first in its level. Artifact: `src/lib/apply/queue-ranking.ts:22`; test `queue.test.ts:825`.
- **[supported]** AC-11: `auto` refuses nothing for the pay, and the reasons say pay unknown. Artifact: `src/lib/apply/autofire.ts:622`; test `submit-policy.test.ts:145,155,170`.
- **[supported]** AC-12: no ask from a flagged figure. Artifact: `normalizeRate()` unchanged; tests `comp-anomaly.test.ts:138,149`. It holds only while the flag is there.
- **[supported]** AC-13: a correction sets the level at once; a manual level stays. Artifact: test `comp-anomaly.test.ts:173`. Store test: no manual level changed.
- **[supported]** AC-14: the three commands pass. See Command/Test Results.
- **[absent]** AC-15 LIVE: needs a deploy.

### REWORK 2
- **[failed]** R2-F1: above 500 an hour or 30,000 a month, any other unit of pay in the text flags the figure, unless the text ties it to its own unit.
  Artifact: `src/lib/matching/comp-detection.ts:134-140`. The rule works for all words the unit pattern knows: of 6,696 generated spellings only the 216 with "pm" were missed (round 2: 5,706).
  Two parts fail: a raw pay field cancels the flag that the text raises (R3-F1), and a unit word without "per", "a", "/" or a pay word is not seen, even beside the figure: "$1,200 day", "$1,200 by the day", "$1,200 for one day" (R3-F2).
- **[supported]** R2-F1, thresholds: 500 and 30,000 are not high, 30,001 is. Artifact: tests `comp-detection.test.ts:108,125`; both fail when a constant is moved by one.
- **[supported]** R2-F1, the rules run uses the same rule. Artifact: `src/lib/store/matching-rules.ts:87`; test `matching-rules.test.ts:183`.
- **[supported]** R2-F1, not flagged: "hours per week", "a week ago", "not a monthly role", own unit, no unit. Artifact: test `comp-detection.test.ts:108`. Limit: "20h/week" is still read as a unit of pay (R3-F4).
- **[supported]** R2-F2: a null list stays null when a group newly matches, and the level tied to another group stays. Artifact: `src/lib/store/gigs.ts:857`; test `matching-rules.test.ts:268`, which fails without the change.
  Store test: 0 null lists became lists (round 2 head: 510).
- **[supported]** R2-F2, only missing entries are filled in. Artifact: `src/lib/store/gigs.ts:849`; test `matching-rules.test.ts:283`, which fails without the change. Store test: 0 replaced (round 2 head: 273 profile lists).
- **[supported]** R2-F4: "Daily tasks", "Weekly hours: 40" and "Monthly on-site" are not tied to the figure before them. Artifact: `src/lib/matching/comp-detection.ts:52`; tests `comp-detection.test.ts:129,137`; seven tests fail without it.
- **[failed]** R2-F5: no pattern may take more than linear time.
  Artifact: `src/lib/matching/comp-detection.ts:35,112`. The "<" case is fixed (test `:141`). But "$5/day", 100,000 spaces or line breaks, then "$6" takes 8 to 10 seconds, and twice the spaces take four times as long. The test starts with no figure before the spaces, so it does not see this (R3-F3).
- R2-F3 is plt-18; `plt-18-scan-keeps-the-text.yaml` has the flag as an acceptance criterion and asks for one deploy. Not judged here.

### REWORK 1, still true on this head
- **[supported]** F1 patterns below the thresholds: test `comp-detection.test.ts:53`. **[supported]** F2: `matching-rules.test.ts:255`. **[supported]** F3: `matching-rules.test.ts:291`.
  **[supported]** F5: `comp-anomaly.test.ts:160`. **[supported]** F6: `docs/ARCHITECTURE.md:201`. **[supported]** F7: `matching-rules.test.ts:308`.

### DO NOT items
- **[supported]** No refusal, hold, setting or skip for check pay. Artifact: `src/lib/apply/autofire.ts:619-632`.
- **[supported]** No ask, market figure or scale built from a flagged figure. Artifact: `src/lib/apply/pay.ts` is not in the diff.
- **[supported]** No figures in rule reasons. Artifact: `src/lib/matching/priority-level.ts:93-124`.
- **[absent]** `apply.payCheck` not written to a live config early: a deploy step. The diff writes none.

### Command/Test Results
- **[supported]** `npm test`: 416 files and 5373 tests passed, 3 skipped, exit 0. A first run was stopped by a 30 minute limit of the reviewer's own tool, with no failure up to then.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[absent]** CI on this head: cancelled after 15 minutes because no runner took the job (0 steps ran). It says nothing about the code and must run again before a merge.
- Seven faults made on purpose in a scratch copy (no high rule, both constants, no R2-F4, old tag pattern, null list, replaced entries): all seven were caught.

## Summary
31 supported, 3 failed, 3 absent. Evidence only, no verdict.
