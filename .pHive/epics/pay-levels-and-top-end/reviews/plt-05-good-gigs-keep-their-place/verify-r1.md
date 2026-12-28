# Verify evidence, plt-05 round 1

skill_invoked: skills/verify/SKILL.md
Pull request 715, head 624d1ec479b07efe195daea96d7de8520faec19f. Compared with dev 322227a4.
"Q" is `src/lib/apply/__tests__/queue.test.ts`, "P" is `src/lib/apply/__tests__/pacing.test.ts`.
"Random runs": invented queues of 150 gigs (two groups, private floor, six kinds of pay, stale and missing tiers, drafts, closed and unavailable gigs, rows evicted earlier), cleaned three times, then previewed and claimed to the end.
16 runs with zero to four levels, some with `payNotPostedBefore` or `hold`, and 4 more without levels on this head and on dev.
"Faults": ten changes made on purpose in a scratch copy, one at a time. The live store and config were not opened.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: with three levels a green gig without posted pay comes after the second and before the third.
  Artifact: `src/lib/apply/queue-ranking.ts:38`; Q "sits before the last level...", which checks preview and claims, with one, two and three levels, a configured place and a place before the only level. Faults in the one-level place and in the configured place were caught.
- **[supported]** AC-2: a level with `unbanded: "include"` takes the gig.
  Artifact: `src/lib/apply/queue-ranking.ts:38`; Q "leaves a gig in the level that includes unposted pay", which uses the real `assignPriorityLevel()`. Fault caught.
- **[supported]** AC-3: under hold the green gig is claimable and the yellow one is held.
  Artifact: `src/lib/store/apply-queue.ts:340-342`; Q "is claimable under hold...", preview and claim. Fault caught.
- **[supported]** AC-4: a leveled gig with a red title word stays with the note when a keyword matches, and is evicted when nothing matches.
  Artifact: `src/lib/apply/pacing.ts:459,472,564`; P "a red title word evicts...", P "counts only the core titles and keywords of the gig's own groups".
  Limit: the tests cover keyword tiers only. With a tier made from the score the note is not true (review F3).
- **[supported]** AC-5: a row evicted for low fit whose gig has a level is queued again; a row the owner skipped stays.
  Artifact: `src/lib/store/apply-queue.ts:390`, `src/lib/apply/pacing.ts:569`; P "puts a row evicted for low fit back...". Two faults caught (no second check, any note accepted).
  The test covers another note, an ignored gig, a rejected draft and an application on record. By reading: abandoning a stuck application sets every row of the gig to `done` (`src/lib/store/stuck-work.ts`), so it does not come back.
- **[supported]** AC-6: without levels the result is the same as before.
  Artifact: P "evicts and revives nothing new without levels", Q "does nothing without levels". Random runs: rows, notes, tiers, bands, evictions, preview, skip reasons and claims were identical to dev, byte for byte, in 4 of 4 runs.
- **[supported]** AC-7: `npm test`, `npm run typecheck` and `npm run eval:apply` pass. See the command results.
- **[absent]** AC-8 LIVE: the count in the position and the number of revived rows on the live install. It needs a deploy. The means exist: `src/lib/status/level-readiness.ts:133`, `src/lib/apply/queue.ts:379`, `src/scheduler/daily-apply.ts:62`. See review F2 for when no row can come back.

### DO
- **[supported]** `levelPosition()` and `PAY_NOT_POSTED` with the shape asked for, used in `buildRankKey()`.
  Artifact: `src/lib/apply/queue-ranking.ts:12-60`. `turnGroup` is declared and never set.
- **[supported]** Conditions of the position: no level, not title-only, best tier green, no rate or `hours-unknown` or `not-comparable`.
  Artifact: `src/lib/apply/queue-ranking.ts:25`; Q "takes only a green gig whose pay is unknown", 11 cases.
- **[supported]** The place, `apply.payNotPostedBefore`, and the schema that rejects an unknown id.
  Artifact: `src/lib/config/schema.ts:451,756`; `src/lib/config/__tests__/apply-schema.test.ts`.
- **[supported]** Hold does not hold a gig in the position. Artifact: as AC-3.
- **[supported]** A leveled gig is not evicted for low fit or age; floor, closed and unavailable still evict.
  Artifact: `src/lib/apply/pacing.ts:472-502`; P "does not evict a gig in a level...", P "still evicts a gig in a level below a private floor...". Fault caught.
- **[failed]** "Rows ... go back to `queued` when the gig is open and now has a position", to the letter.
  Artifact: `src/lib/store/apply-queue.ts:403`. A row that cleanup would evict again stays parked. This is a sound deviation: the literal rule brings a red or below-floor row back in the cleanup that evicted it, and the fault that removes the check shows it. The story text should be corrected.
- **[supported]** Revival is called after a rules run and after cleanup.
  Artifact: `src/lib/store/matching-rules.ts:114`, `src/lib/apply/pacing.ts:569`; `matching-rules.test.ts` "puts back a row...". Fault caught.

### DO NOT
- **[supported]** The position is not stored. Artifact: no column or write in the diff; only a row note.
- **[supported]** No reserved level id, and no gig gets "pay-not-posted" as a level. Artifact: `src/lib/apply/queue-ranking.ts:47` returns `levelId: null`.
- **[supported]** No hard limit in Needs is weakened. Artifact: `gate.ts` and `priority-level.ts` are not in the diff.
- **[supported]** A row the owner skipped by hand does not come back. Artifact: as AC-5.

### Fallback Claims (what the developer reported)
- **[supported]** `MATCHING_RULES_VERSION` stays 2 and no criterion needs a new run. Artifact: `src/lib/store/matching-rules.ts:16`. Limit: review F2.
- **[supported]** Revival is narrower than the text. Artifact: as above.
- **[supported]** A gig in the position can still be evicted for low fit, band or age. Artifact: `src/lib/apply/pacing.ts:486-499`. Tried: unscored or scored 0.7, 9 days old, both evicted and not revived; a leveled gig scored 0.7 of the same age stays (review F1).
- **[supported]** A gig pinned to no level does not take the position. Artifact: `src/lib/apply/queue-ranking.ts:27`; Q "the owner's pin to no level".
- **[supported]** The files outside the list were needed. Artifact: `level-readiness.ts`, `queue.ts`, `mcp/tools/apply.ts` and `docs/mcp-setup.md` serve the LIVE criterion; `daily-apply.ts` shows the revived count; `queue-revive.ts` shares the guards against a second application with #700.

### Command/Test Results
- **[supported]** `npm test`
  Artifact: 5457 passed, 3 skipped, 1 failed of 5461, on a machine with a load of 40 to 70. The failure was a 30 second timeout in `src/mcp/__tests__/profile-tools.test.ts`, which the change does not touch. Alone, the file passes (2 of 2). CI on the same head is green.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.

### Also tried
- Random runs with levels: preview order equal to claim order, positions never out of order, no row evicted and revived in one cleanup, nothing evicted or revived in the second and third cleanup.
- Three programs cleaning one store at the same moment: one did the work, the others 0; never two active rows of one gig through revival.
- Each changed module and its neighbors loaded first on its own: no fault from the import cycle.
- Dev rejects a config with `apply.payNotPostedBefore` ("Unrecognized key"), as the docs say.

## Summary
25 supported, 1 failed, 1 absent — evidence only, no verdict.
