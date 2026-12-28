# Verify evidence, plt-05 round 2

skill_invoked: skills/verify/SKILL.md
Pull request 715, head a9766f47c054681f8f394417c73928a4b58c30bd. Only the fix commit is new (`git diff 624d1ec4..a9766f47`): `pacing.ts`, `apply-queue.ts`, `queue-revive.ts`, the docs and `pacing.test.ts`.
"P" is `src/lib/apply/__tests__/pacing.test.ts`, "Q" is `src/lib/apply/__tests__/queue.test.ts`. Criteria whose code did not change rest on verify-r1.md and on Q and P, which pass on this head.
"Random runs": 12 invented queues of 150 gigs with one to three levels, keyword and score tiers, a group without a role area, empty and deleted matched groups. Cleaned four times over 52 days, then previewed and claimed.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: unposted pay comes after the second of three levels. Artifact: `src/lib/apply/queue-ranking.ts:38`, unchanged; Q.
- **[supported]** AC-2: a level with `unbanded: "include"` takes the gig. Artifact: `src/lib/apply/queue-ranking.ts:38`, unchanged; Q.
- **[supported]** AC-3: claimable under hold, yellow held. Artifact: `src/lib/store/apply-queue.ts:340-342`, unchanged; Q.
- **[supported]** AC-4: a red title word keeps or evicts a leveled gig as its core titles and keywords say.
  Artifact: `src/lib/apply/pacing.ts:464-473`; P "a red title word evicts...". Tried with keyword, score and percentile tiers.
  Limit: it does not evict when the gig's list of matched groups is empty or names only deleted groups (review N1).
- **[supported]** AC-5: evicted for low fit, now in a level: queued again; skipped by the owner: stays. Artifact: `src/lib/store/apply-queue.ts:390`; P "puts a row evicted for low fit back...".
- **[supported]** AC-6: no levels, same result as dev.
  Artifact: 5 random runs without levels, on this head and on dev 322227a4: rows, notes, tiers, bands, evictions, preview, skip reasons and claims identical, byte for byte. P and Q have the tests.
- **[supported]** AC-7: tests, typecheck and evals pass. See the command results.
- **[absent]** AC-8 LIVE: needs a deploy. The developer reports that the live queue holds no evicted row, so the number of revived rows would be 0. Not checked here.

### Round 1 findings, as claims
- **[supported]** F1: age does not evict a gig in the "pay not posted" position, and one evicted for age comes back.
  Artifact: `src/lib/apply/pacing.ts:512`; P:468, without a score and with 0.7. With the change undone both cases fail. Low fit still evicts there.
- **[absent]** F2: the live queue holds no evicted row, so nothing needs reviving. Artifact: only the developer's report; the live store was not opened here. That there is no code change is right if it holds.
- **[supported]** F3: red from a score does not evict a leveled gig and leaves no note.
  Artifact: `src/lib/apply/pacing.ts:470`; P:478. With the check undone both cases fail. Percentile groups and a group without a role area were tried and behave the same.
- **[supported]** F4: the docs say company slots do not use the position yet. Artifact: `docs/ARCHITECTURE.md:2796`.
- **[supported]** F5: `has_draft` is set on revival. Artifact: `src/lib/store/queue-revive.ts:28`; P "puts a row evicted for low fit back...", which fails without it.
- **[supported]** F5: `pay_top` stays current while a row is parked.
  Artifact: `src/lib/store/queue-pay.ts:5` updates every row that is not `done`; called on each scan write (`src/lib/store/gigs.ts:471`) and each change of a pay flag (`:1252`, `:1264`). Tried: a parked row had the new pay after a rescan, before revival.
- **[supported]** F6: the guard on `submitting` and `submitted` drafts is tested. Artifact: P:558. With the guard removed the test now fails.
- **[supported]** F7: the story text names the second check, the age rule and the score rule, and the metric leaves out title-only and pinned gigs. Artifact: `stories/plt-05-good-gigs-keep-their-place.yaml`.
- **[supported]** The old test "still evicts for low fit and age..." was changed for a good reason: its gig was green without pay, which now has the position and must stay.
  Artifact: P:462. Limit: it does not prove the age rule (review N2).

### DO NOT
- **[supported]** No stored position, no reserved level id, no weaker hard limit, no revival of a row the owner skipped. Artifact: the fix commit touches none of them; see verify-r1.md.

### Command/Test Results
- **[supported]** Full `npm test`, `npm run typecheck`, `npm run eval:apply`. Artifact: GitHub CI run 52402177870 on a9766f47, completed with success; it runs all three and the end-to-end tests. Not repeated here in full because of the load.
- **[supported]** P and Q here: 123 passed of 123. `tsc --noEmit` here: no error in the project's files.

### Also tried
- Eviction and revival with the new age rule: in 12 random runs no row was evicted and revived in one cleanup, nothing came back in later cleanups, and preview order was equal to claim order.

## Summary
18 supported, 0 failed, 2 absent — evidence only, no verdict.

## After round 2 (note by the integrator, not the reviewer)
N1 and N2 fixed in a4ee5cfc: `pacing.test.ts` and `queue.test.ts` 125 of 125, typecheck 0. The age test now fails when the age rule is turned off.
