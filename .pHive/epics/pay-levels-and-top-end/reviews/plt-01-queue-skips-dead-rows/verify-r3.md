skill_invoked: skills/verify/SKILL.md

# Verify, round 3: plt-01-queue-skips-dead-rows

Pull request 703, head `e775d85e`, base `5f9d63b6`. Line numbers and command results are from that head. Paths are relative to the repository root. The whole pull request diff was read as one. "Run" means the parser was run on the text, on this head and on `dev`.

## Verify Evidence

### Acceptance Criteria

- **[supported]** AC-1: closed and unavailable gigs are neither listed nor claimed, and each appears in `skipped` with its reason.
  Artifact: `src/lib/store/apply-queue.ts:307-308`; tests `src/lib/store/__tests__/apply-queue.test.ts:157,172`.
- **[supported]** AC-2: a row that needs a check is still handed out when its gig is archived.
  Artifact: `src/lib/store/apply-queue.ts:307`; test `src/lib/store/__tests__/apply-queue.test.ts:186`.
- **[supported]** AC-3: `$150,000 - $180,000k/yr` gives 150,000 to 180,000 a year; `$150K - $200K` still gives 150,000 to 200,000.
  Artifact: test table `src/lib/sources/__tests__/ladders.test.ts:73-83`; run.
- **[supported]** AC-4: `$150K - 180,000` gives 150,000 to 180,000.
  Artifact: `src/lib/sources/__tests__/ladders.test.ts:78`; run.
- **[supported]** AC-5: `$150K - 1,000 employees`, `$150K - 5,000+ employees` and `$95/hr - 94105` have no maximum; `$5K - 7,500 per month` gives at most 7,500 a month.
  Artifact: `src/lib/sources/ladders-parse.ts:98-109`; tests `src/lib/sources/__tests__/ladders.test.ts:94,95,99,119`; run. It holds for these texts, not for the general rule in RW2-3.
- **[supported]** AC-6: reserving an archived gig by key is refused with `gig is archived`, and no place is used.
  Artifact: `src/lib/store/apply-reservations.ts:141-145`; test `src/lib/store/__tests__/apply-reservations.test.ts:37`.
- **[supported]** AC-7: after a rescore, `pay_top` for 120 an hour equals what `enqueueGigForApply()` stores.
  Artifact: `src/lib/apply/pacing.ts:501`; test `src/lib/apply/__tests__/pacing.test.ts:322`.
- **[supported]** AC-8: `npm test`, `npm run typecheck` and `npm run eval:apply` pass.
  Artifact: see Command/Test Results.
- **[absent]** AC-9 (LIVE): the live batch holds no gig that is not `new`, the skipped count is recorded, and carried patches are compared before the first deploy.
  Artifact: none. It cannot be met before a deploy, and the pull request says so.

### REWORK items

- **[supported]** RW-1 (F3): the second figure may drop its dollar sign.
  Artifact: as AC-4.
- **[supported]** RW-2 (F4): reserving a closed gig is refused with the batch's reason, unless the row needs a check.
  Artifact: `src/lib/store/apply-reservations.ts:20-25,135-145`; tests `src/lib/store/__tests__/apply-reservations.test.ts:37,51,60,68`.
- **[supported]** RW-3 (F5, F6): the `payTop` comment says yearly, and the daily summary counts closed rows as closed.
  Artifact: `src/lib/store/apply-queue.ts:113`; `src/scheduler/daily-apply.ts:146-148`; test `src/lib/apply/__tests__/pacing.test.ts:454`.
- **[supported]** RW-4: the row of a gig that reopens is handled in plt-15.
  Artifact: `src/lib/store/queue-revive.ts` in pull request 705. See the merge check.
- **[supported]** RW2-1: a second figure without a dollar sign never takes the `k` of the first.
  Artifact: `src/lib/sources/ladders-parse.ts:98`; tests `src/lib/sources/__tests__/ladders.test.ts:118-126`.
- **[supported]** RW2-2: it is dropped when lower than the first, or when the first is hourly and it is 10,000 or more.
  Artifact: `src/lib/sources/ladders-parse.ts:101-102`; tests `src/lib/sources/__tests__/ladders.test.ts:94-101`.
- **[failed]** RW2-3: a number of people, a postal code or a year is never read as pay.
  Artifact: `src/lib/sources/ladders-parse.ts:69-72,105`. Run: `$120K - 300,000 patients served` gives a maximum of 300,000 (none on `dev`), and `$90/hr - 9,000 students` gives 9,000 an hour (none on `dev`). `$50K - 94000`, a round postal code, gives 94,000. The tests cover only nouns that are in the pattern. No text with a year failed.

### DO NOT items

- **[supported]** DN-1: the preview deletes or parks nothing.
  Artifact: only a comment changes in `src/lib/store/apply-queue.ts`.
- **[supported]** DN-2: `scoreQueueCandidate()` is unchanged.
  Artifact: `src/lib/apply/pacing.ts` is not in the diff.
- **[supported]** DN-3: no yearly upper limit is added.
  Artifact: `src/lib/sources/ladders-parse.ts:100-109` compares the second figure with the first only.

### Cross-cutting

- **[supported]** Documentation covers the refusal and the closed count.
  Artifact: `docs/ARCHITECTURE.md:2702-2706`.

### Fallback Claims

- **[supported]** The pull request's list of texts it leaves unchanged is correct, and only the last is the same on `dev`.
  Artifact: run; figures are in `review-r3.yaml`, R3-1.
- **[supported]** `$65000 - 72500` keeps only its minimum, as on `dev`.
  Artifact: `src/lib/sources/ladders-parse.ts:104`; run on both.
- **[supported]** No hold event is recorded for a closed gig.
  Artifact: `src/lib/store/apply-reservations.ts:142-145`; test `src/lib/store/__tests__/apply-reservations.test.ts:37`.

### Command/Test Results

- **[supported]** `npm test`: 406 files passed, 1 skipped; 5,014 tests passed, 3 skipped.
  Artifact: own run on `e775d85e` with at most 3 workers, exit 0.
- **[supported]** `npm run typecheck`: no errors.
  Artifact: own run on `e775d85e`, exit 0.
- **[supported]** `npm run eval:apply`: no failed case.
  Artifact: own run on `e775d85e`, exit 0.
- **[supported]** The head merges with pull requests 704 (`3c12025b`) and 705 (`886d2463`) without a conflict.
  Artifact: throwaway worktree, since removed. Typecheck passed. The apply tests and the queue, reservation, reopen, snapshot, merge and Ladders tests passed: 66 files, 1,316 tests. The full suite was not run on the merged tree.
- **[supported]** Live rows are not lost on the merged tree.
  Artifact: a temporary test, since deleted, run with and without the rescorer. A gig that went missing left the batch and was refused a place. Seen again, it was back in the batch and could be reserved. An ignored gig was claimed again after it was set to `new`. Open rows and a row whose gig is not stored were handed out throughout.
- **[supported]** GitHub CI on `e775d85e`: success.
  Artifact: check `ci` on the pull request, read at the end of this review.

## Summary

27 supported, 1 failed, 1 absent. Evidence only, no verdict.
