skill_invoked: skills/verify/SKILL.md

# Verify, round 2: plt-01-queue-skips-dead-rows

Pull request 703, head `89d37d36`, base `5f9d63b6`. Line numbers and command results are from that head. Paths are relative to the repository root. Code that round 1 checked and this pull request does not touch was read again at this head.

## Verify Evidence

### Acceptance Criteria

- **[supported]** AC-1: closed and unavailable gigs are neither listed nor claimed, and each appears in `skipped` with its reason.
  Artifact: `src/lib/store/apply-queue.ts:307-308`; tests `src/lib/store/__tests__/apply-queue.test.ts:157` (applied, interview, archived, ignored) and `:172` (unavailable).
- **[supported]** AC-2: a row that needs a check is still handed out when its gig is archived.
  Artifact: `src/lib/store/apply-queue.ts:307`; test `src/lib/store/__tests__/apply-queue.test.ts:186`.
- **[supported]** AC-3: `$150,000 - $180,000k/yr` gives 150,000 to 180,000 a year; `$150K - $200K` still gives 150,000 to 200,000.
  Artifact: `src/lib/sources/ladders-parse.ts:83`; test table `src/lib/sources/__tests__/ladders.test.ts:73-82`.
- **[supported]** AC-4: `$150K - 180,000` gives 150,000 to 180,000.
  Artifact: `src/lib/sources/ladders-parse.ts:63,66`; the exact text is a case in the same table. The old parser, run on the same text, gave no maximum.
- **[supported]** AC-5: reserving an archived gig by key is refused with `gig is archived`, and no place is used.
  Artifact: `src/lib/store/apply-reservations.ts:141-145`; test `src/lib/store/__tests__/apply-reservations.test.ts:37`. The daily target is 1 and the open gig listed after the closed one still gets the place, so the test proves both halves.
- **[supported]** AC-6: after a rescore, `pay_top` for 120 an hour equals what `enqueueGigForApply()` stores.
  Artifact: `src/lib/apply/pacing.ts:501`; test `src/lib/apply/__tests__/pacing.test.ts:322-332`.
- **[supported]** AC-7: `npm test`, `npm run typecheck` and `npm run eval:apply` pass.
  Artifact: see Command/Test Results.
- **[absent]** AC-8 (LIVE): the live batch holds no gig that is not `new`, the skipped count is recorded, and carried patches are compared before the first deploy.
  Artifact: none. It cannot be met before a deploy, and the pull request says so.

### REWORK items

- **[supported]** RW-1 (F3): the second figure may drop its dollar sign.
  Artifact: `src/lib/sources/ladders-parse.ts:63`; cases as in AC-4. The three negative cases at `src/lib/sources/__tests__/ladders.test.ts:87` hold no number with a comma, so they do not prove that other numbers are left alone. See R2-1 in the review.
- **[supported]** RW-2 (F4): reserving a closed gig by key is refused with the batch's reason, unless the row needs a check.
  Artifact: `src/lib/store/apply-reservations.ts:20-25,135-145`; tests `src/lib/store/__tests__/apply-reservations.test.ts:37,51,60,68`. The first two compare the reason with the batch's own output.
- **[supported]** RW-3a (F5): the `payTop` comment says yearly.
  Artifact: `src/lib/store/apply-queue.ts:113`. Comment only.
- **[supported]** RW-3b (F6): the daily summary counts closed rows as closed, not as deferred.
  Artifact: `src/scheduler/daily-apply.ts:146-148`; test `src/lib/apply/__tests__/pacing.test.ts:454`. It covers archived, unavailable, needs-check and open rows in a run without pacing or ranking, and checks both the message and the counts.
- **[supported]** RW-4: the row of a gig that reopens is handled in plt-15.
  Artifact: `stories/plt-15-reopen-returned-jobs.yaml:52,92` of this epic. This pull request claims nothing for it.

### DO NOT items

- **[supported]** DN-1: the preview deletes or parks nothing.
  Artifact: this pull request changes one comment in `src/lib/store/apply-queue.ts`; the round 1 evidence stands.
- **[supported]** DN-2: `scoreQueueCandidate()` is unchanged.
  Artifact: `src/lib/apply/pacing.ts` is not in the diff.
- **[supported]** DN-3: no yearly upper limit is added.
  Artifact: `src/lib/sources/ladders-parse.ts:83` only picks a multiplier.

### Cross-cutting

- **[supported]** Documentation covers the refusal and the closed count.
  Artifact: `docs/ARCHITECTURE.md:2702-2706`.

### Fallback Claims

- **[supported]** The pull request says a number such as `401k` or `40 hours` after a dash is still not read as pay.
  Artifact: `src/lib/sources/__tests__/ladders.test.ts:87`, and both texts run through the parser. It holds for these texts only; `1,000 employees` is read as pay (R2-1).
- **[supported]** The pull request says no hold event is recorded for a closed gig.
  Artifact: `src/lib/store/apply-reservations.ts:142-145`; asserted at the end of the test at `src/lib/store/__tests__/apply-reservations.test.ts:37`.

### Command/Test Results

- **[supported]** `npm test`: 406 files passed, 1 skipped; 4,991 tests passed, 3 skipped.
  Artifact: own run on `89d37d36`, exit 0. The CI check on the pull request also passed.
- **[supported]** `npm run typecheck`: no errors.
  Artifact: own run on `89d37d36`, exit 0.
- **[supported]** `npm run eval:apply`: no failed case.
  Artifact: own run on `89d37d36`, exit 0.

## Summary

21 supported, 0 failed, 1 absent. Evidence only, no verdict.
