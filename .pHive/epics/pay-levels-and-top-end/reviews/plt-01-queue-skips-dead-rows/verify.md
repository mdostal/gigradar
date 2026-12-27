skill_invoked: skills/verify/SKILL.md

# Verify: plt-01-queue-skips-dead-rows

Pull request 699, merge `1f8127dd`. Line numbers and command results are from `5f9d63b6`, which also holds plt-08 and plt-15. Paths are relative to the repository root.

## Verify Evidence

### Acceptance Criteria

- **[supported]** AC-1: closed and unavailable gigs are neither listed nor claimed, and each appears in `skipped` with its reason.
  Artifact: `src/lib/store/apply-queue.ts:307-308`; tests `src/lib/store/__tests__/apply-queue.test.ts:157` (applied, interview, archived, ignored) and `:172` (unavailable). Both test the preview function and the claim. `listApplyBatch()` itself is asserted only for archived and unavailable gigs (`src/lib/apply/__tests__/queue.test.ts:357`); the other statuses rest on the shared candidate function.
- **[supported]** AC-2: a row that needs a check is still handed out when its gig is archived.
  Artifact: `src/lib/store/apply-queue.ts:307`; test `src/lib/store/__tests__/apply-queue.test.ts:186`, a real claim with the flag asserted.
- **[supported]** AC-3: `$150,000 - $180,000k/yr` gives 150,000 to 180,000 a year; `$150K - $200K` still gives 150,000 to 200,000.
  Artifact: `src/lib/sources/ladders-parse.ts:79`; test cases `src/lib/sources/__tests__/ladders.test.ts:74` and `:77`.
- **[supported]** AC-4: after a rescore, `pay_top` for 120 an hour equals what `enqueueGigForApply()` stores.
  Artifact: `src/lib/apply/pacing.ts:500-501`; test `src/lib/apply/__tests__/pacing.test.ts:321`. It enqueues through that function, puts the raw 120 in the row, rescores, and expects 249,600 again.
- **[supported]** AC-5: `npm test`, `npm run typecheck` and `npm run eval:apply` pass.
  Artifact: `test.log`, `typecheck.log`, `eval.log`, each ending in `exit 0`.
- **[absent]** AC-6 (LIVE): the live batch holds no gig that is not `new`, the skipped count is recorded, and carried patches are compared before the first deploy.
  Artifact: none. It cannot be met before a deploy. The pull request says it is not tested on a live install.

### DO items

- **[supported]** DO-1: read `status` and `unavailable_since` from the existing join, and skip with `gig is <status>` or `listing unavailable`.
  Artifact: `src/lib/store/apply-queue.ts:307-308` and the join in the same query; tests as in AC-1.
- **[supported]** DO-2: keep a `needs_check = 1` row whatever the gig's status.
  Artifact: `src/lib/store/apply-queue.ts:307-308`; test `src/lib/store/__tests__/apply-queue.test.ts:186` covers archived and unavailable.
- **[supported]** DO-3: leave a row whose gig is missing as it was.
  Artifact: the left join gives null, so neither condition matches; test `src/lib/store/__tests__/apply-queue.test.ts:195`.
- **[supported]** DO-4: ignore a `k` suffix on a figure of 10,000 or more, own or inherited.
  Artifact: `src/lib/sources/ladders-parse.ts:79,83`; test cases `src/lib/sources/__tests__/ladders.test.ts:74` (own) and `:76` (inherited, second figure with a dollar sign).
- **[failed]** DO-4b: the story's own inherited example, `$150K - 180,000`, is covered.
  Artifact: `src/lib/sources/ladders-parse.ts:59,62`. The pattern needs a dollar sign on the second figure. Running the parser on this exact text returned a minimum of 150,000 and no maximum. The top figure is lost, not inflated, and was lost before this change too. The test uses `$150K - $180,000` instead, so it does not prove the example.
- **[supported]** DO-5: the rescorer computes `pay_top` with `effectiveAnnualPostedPay(refreshedGig)`.
  Artifact: `src/lib/apply/pacing.ts:501`; tests `src/lib/apply/__tests__/pacing.test.ts:321` (hour, month, year) and `:335` (flagged pay is cleared).
- **[supported]** DO-6: keep the stored value when no rate is posted.
  Artifact: `src/lib/apply/pacing.ts:500-501`; test `src/lib/apply/__tests__/pacing.test.ts:347`.

### DO NOT items

- **[supported]** DN-1: the preview deletes or parks nothing.
  Artifact: the new conditions sit in a SELECT; the writes in the function stay behind `if (claiming)` at `src/lib/store/apply-queue.ts:347`. The test at `src/lib/store/__tests__/apply-queue.test.ts:157` checks the row is still `queued` with 0 attempts after both a preview and a claim.
- **[supported]** DN-2: `scoreQueueCandidate()` is unchanged.
  Artifact: the diff of `src/lib/apply/pacing.ts` has two hunks, the import and the rescorer.
- **[supported]** DN-3: no yearly upper limit is added.
  Artifact: `src/lib/sources/ladders-parse.ts:79` only picks a multiplier. Running the parser on `$5M - $10M` still returned 5,000,000 to 10,000,000.

### Cross-cutting

- **[supported]** Documentation: `docs/ARCHITECTURE.md` lists closed and unavailable gigs among the rows a claim skips.
  Artifact: `docs/ARCHITECTURE.md:2698-2702`.

### Fallback Claims

- **[supported]** A row passed over by a claim is claimable again once its gig is set back to `new`.
  Artifact: `src/lib/store/__tests__/apply-queue.test.ts:168`. This does not hold for a row that the rescorer has already parked; see the review.

### Command/Test Results

- **[supported]** `npm test`: 405 files passed, 1 skipped; 4,976 tests passed, 3 skipped.
  Artifact: `test.log`, `exit 0`.
- **[supported]** `npm run typecheck`: no errors.
  Artifact: `typecheck.log`, `exit 0`.
- **[supported]** `npm run eval:apply`: no failed case.
  Artifact: `eval.log`, `exit 0`.

## Summary

19 supported, 1 failed, 1 absent. Evidence only, no verdict.
