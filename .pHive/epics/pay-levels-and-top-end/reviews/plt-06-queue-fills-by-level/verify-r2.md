# Verify evidence, plt-06 round 2

skill_invoked: skills/verify/SKILL.md
Pull request 721, head 88ad1dbfcbab548a4a0ab8fbc4b5710ca6ada6d7. New since round 1: commit 88ad1dbf. The merge of dev (PR 717) was not reviewed.
"F" is `src/lib/apply/queue-fill.ts`, "Q" is `src/lib/apply/__tests__/queue-fill.test.ts`, "R" is `src/lib/apply/__tests__/runner.test.ts`.
"Probe" is a throwaway script on invented stores, kept outside the repository and deleted.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: position order up to `perRun`, counted per level. Artifact: F:73-83; Q "adds chosen levels in position order...".
- **[supported]** AC-2: the same fill again adds nothing. Artifact: Q "adds nothing the second time". Limit as in round 1: only when `perRun` left nothing out.
- **[supported]** AC-3: applied to at another board: `already-applied`, takes no place in the limit. Artifact: F:78; Q "checks for duplicates down the order...".
- **[supported]** AC-4: a dry run leaves the store unchanged and counts what a real fill does. Artifact: Q "a dry run changes nothing..."; probe, 40 of 40 random fills equal.
- **[supported]** AC-5: `topLeftOut` names a high-paying gig without a figure. Artifact: Q "names at most ten gigs...".
- **[supported]** AC-6: a fill that throws: complete scan, one issue. Artifact: R "keeps the scan whole when it fails...".
- **[supported]** AC-7: added without research. Artifact: Q "adds without research on file...".
- **[supported]** AC-8: `turnGroup` accepted, order unchanged. Artifact: `apply-schema.test.ts` "accepts queueFill..."; R "turnGroup on two levels...".
- **[supported]** AC-9: tests, typecheck and evals pass. See the command results.
- **[absent]** AC-10 LIVE: needs a deploy.

### Round 1 findings, as claims
- **[supported]** F1: chosen gigs are judged again inside the write transaction, with the same function. Artifact: F:86-101; Q "judges a chosen gig again..." (8 kinds) and "judges an evicted row again...".
  Probe, my own round 1 cases: draft submitting or rejected, listing gone, pinned to no level, parked on another platform, and also ignored and merged away. None was added, each counted under its new reason, nothing was claimable.
- **[supported]** F2: a gig whose matched groups are all deleted is `check-failed`. Artifact: F:153; Q "adds a gig only when a group in the config takes it...".
  Probe: also for a gig without posted pay. A gig with one group left, or never matched, is added.
- **[supported]** F3: a gig marked as a scam by key or company is left out, also when it has an evicted row. Artifact: F:131, F:154; Q "does not add a gig marked as a scam..."; probe, also with a legal suffix.
- **[supported]** F4: duplicate checks stop once `perRun` gigs are free. Artifact: F:75-80; Q counts the checks. Timing below.
- **[supported]** F5: the tool text and `docs/mcp-setup.md` say that `already-applied` is a lower bound. Artifact: `src/mcp/tools/apply.ts`, `fill_apply_queue`.
- **[supported]** F6: judging no longer writes. Artifact: Q "takes the write lock only to try out evicted rows and to write".
  Limit: with evicted rows a dry run still writes rolled back pages: WAL 0 to 21 kB with 10 such rows, contents unchanged (review N3).
- **[supported]** F7: a paywalled gig without an employer link is left out. Artifact: F:154; Q "does not add a gig behind a paywall..."; probe.

### Developer's claims
- **[supported]** Added plus left out equals the gigs looked at. Artifact: probe, 40 of 40 random fills, dry and real. No applied, ignored, closed, paywalled, rejected or submitting gig among the rows.
- **[supported]** A real fill takes about 0.5 s. Artifact: see Measured.
- **[failed]** The write lock is held for at most 0.23 s. Artifact: 0.03 to 0.9 s here, and 1.4 s with 200 evicted rows. Still under the 5 s busy timeout; a measurement on a busy machine, not a fault in the code.
- **[supported]** An application recorded on another board's copy during the fill is caught by the claim. Artifact: probe: the gig is added, the claim sets the row to done and hands out nothing.

### Refactors outside the story's list
- **[supported]** Cleanup, preview and claims equal dev.
  Artifact: 14 random queues of 70 gigs on this head and on dev 1bb5b8da: two cleanups 20 days apart, two previews, 8 claims, scam checks, then all queue rows, tiers and bands. Same hash 14 of 14.
  Covered: keyword, score and percentile tiers, private floors, a source without groups, no levels, evicted and hand-parked rows.
- **[supported]** `acceptedByAi` and `resolveScopedGroups` are only exported. Artifact: `src/lib/store/gigs.ts:872`, `src/lib/apply/pacing.ts:421`.

### Command/Test Results
- **[supported]** Full `npm test`, typecheck, `eval:apply` and end-to-end tests. Artifact: GitHub CI run 52424306654 on this head, success. Not repeated here in full because of the load.
- **[supported]** Ten related test files here: 254 of 254 passed. Nine passed together. `runner.test.ts` lost contact with its worker twice ("Timeout calling onTaskUpdate", load 50 to 65, no failed assertion) and then passed 34 of 34 alone with `--pool=threads`.
- **[supported]** `npm run typecheck` here: exit 0. `npm run eval:apply` here: exit 0.

### Measured
Same invented store as in round 1 (5,000 gigs, 1,000 open, 800 applications), load 52 to 65, a new process for each fill.
- Fill: 0.43 to 1.26 s, processor time 0.46 to 0.62 s. Round 1: 10.6 to 15.5 s and 8.8 to 11.6 s.
- 200 evicted rows to try out: 2.6 s, processor time 0.5 s.
- Two fills at once: 20 rows, no gig twice; the second counts 20 `already-queued`.

## Summary
24 supported, 1 failed, 1 absent — evidence only, no verdict.

## After round 2 (note by the integrator, not the reviewer)
N1 and N3 done in a3e38936: 57 of 57 in the two related files, typecheck 0. N2 stays: the next scan of the gig corrects it.
