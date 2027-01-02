# Verify evidence, plt-06 round 1

skill_invoked: skills/verify/SKILL.md
Pull request 721, head 6a73630db5accbe1db052b69c17781b27c1f4ebe. First round, so there is no REWORK.
"F" is `src/lib/apply/queue-fill.ts`, "Q" is `src/lib/apply/__tests__/queue-fill.test.ts`, "R" is `src/lib/apply/__tests__/runner.test.ts`.
"Probe" is a throwaway script on invented stores, kept outside the repository and deleted.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: rows are added in position order up to `perRun` and counted per level. Artifact: F:72-77; Q:77, which also compares with `listApplyBatch()`.
- **[supported]** AC-2: the same fill again adds nothing. Artifact: Q:90.
  Limit: true only when `perRun` left nothing out. Otherwise the next fill takes the next gigs, as the docs say.
- **[supported]** AC-3: applied to at another board: not added, `already-applied`. Artifact: F:72, F:153; Q:99.
- **[supported]** AC-4: a dry run leaves the store unchanged and counts what a real fill does. Artifact: Q:115 compares every table.
  Probe: 6 random stores, 4 fills each: 24 of 24 dry results equal the real ones.
  Limit: contents are unchanged, but the dry run takes the write lock and adds rolled back pages to the WAL file (review F6).
- **[supported]** AC-5: `topLeftOut` names a high-paying gig left out by the limit, without a figure. Artifact: F:157-169; Q:131.
- **[supported]** AC-6: a fill that throws: complete scan, one issue. Artifact: F:180-196; R:729, two failing scans and one issue, without the error text.
- **[supported]** AC-7: research required and none on file: still added. Artifact: F:90 passes no `requireResearch`; Q:152.
- **[supported]** AC-8: `turnGroup` on two levels is accepted and changes no order. Artifact: `src/lib/config/schema.ts:428`; `src/lib/config/__tests__/apply-schema.test.ts:132`, R:741, and a saved config in `src/mcp/__tests__/apply-tools.test.ts:209`.
- **[supported]** AC-9: tests, typecheck and evals pass. See the command results.
- **[absent]** AC-10 LIVE: needs a deploy.

### DO items not covered above
- **[supported]** Added plus left out equals the gigs looked at. Artifact: F:105-116; Q:157. Probe: 24 of 24 random fills, dry and real.
- **[supported]** `apply.queueFill`: keys, defaults, level ids must exist. Artifact: `src/lib/config/schema.ts:454`, `:773`; Q:167, Q:173; `apply-schema.test.ts:132`.
- **[supported]** Called after the inbox leads, only when enabled and a source was recorded. Artifact: `src/lib/apply/runner.ts:731`; R:714, R:722.
- **[supported]** Setting absent or off: a scan behaves as before. Artifact: F:181 returns before anything is read; the other edits on the scan's path are a named constant with the same text (`pacing.ts`) and an optional filter nobody else passes (`apply-queue.ts`). R:714 checks rows, stored fills and issues.
- **[supported]** Callers that scan some sources pass the full config. Artifact: `src/scheduler/index.ts:664`, `src/mcp/tools/ops.ts:121`, `src/app/issues/actions.ts:332`, `src/lib/apply/runner.ts:237`; R:702.
- **[supported]** Real fills are stored in `queue_fill_runs`. Artifact: `src/lib/store/schema.ts:840`; Q:281.
- **[supported]** `fill_apply_queue` is a dry run by default and `WRITE_IDEMPOTENT`. Artifact: `src/mcp/tools/apply.ts:131`; `annotations.test.ts:138`, `apply-tools.test.ts:209`.
- **[supported]** Readiness checks `queue-fill-on` and `last-fill`, with the last counts. Artifact: `src/lib/status/level-readiness.ts:64`, `:90`; `level-readiness.test.ts` "says whether the queue fills itself...".

### DO NOT
- **[supported]** No research, no submission and no reservation in a fill. Artifact: F imports none of them.
- **[supported]** Turns are not applied. Artifact: `turnGroup` is read nowhere in `src`.
- **[absent]** `queueFill` and `turnGroup` not in a live config before all clients restart: the live config was not opened. The order is in `docs/ARCHITECTURE.md`.

### Which gigs can get in (claims from the brief)
- **[supported]** Kept out when the gig is in that state before the fill starts: application on record, draft submitting, submitted or rejected, ignored, closed, unavailable, below a private floor, pinned to no level, row skipped by hand.
  Artifact: F:133-148; Q:99, 157, 184, 207, 228, 243. Probe: no such gig among the rows of 24 random fills.
- **[failed]** Kept out when it enters such a state while the fill checks duplicates.
  Probe: a draft rejected or set to submitting, a pin to no level, a listing marked unavailable, or a row parked on another platform during that time: the gig is still added (F:83-92). Review F1.
- **[failed]** A gig whose matched groups were all deleted is kept out.
  Probe: it is added, and with its level eligible under `auto` `evaluateAutoFire()` allows the send. Q:195 and Q:219 cover deleted groups, and Q:219 expects this result. Review F2.
- **[failed]** A gig marked as a scam, by its key or its company, is kept out.
  Probe: it is added, comes first in `list_apply_batch` and gets a reservation. `evaluateAutoFire()` refuses the send. Review F3.
- **[supported]** No pay figure or floor in results, stored runs, issues or logs. Artifact: F:157-169, F:187, F:190; Q:131, R:729. A title is passed on as posted, so a figure in the title itself would show.

### Command/Test Results
- **[supported]** Full `npm test`, `npm run typecheck`, `npm run eval:apply` and the end-to-end tests. Artifact: GitHub CI run 52413748206 on this head, success. The full suite was not repeated here because of the load.
- **[supported]** The nine touched or closest test files here: 277 passed of 277, exit 0.
- **[supported]** `npm run typecheck` here: exit 0. `npm run eval:apply` here: exit 0.

### Measured
Invented store: 5,000 gigs, 1,000 open, 800 applications, 883 candidates, load 40 to 60, a new process for each fill.
- One fill: 10.6 to 15.5 s, of which 8.8 to 11.6 s processor time. Nearly all of it is the duplicate checks.
- Write lock: usually 0.1 to 0.8 s at a time, once 2.2 s. In an earlier run at load 84 another writer waited 5.1 s once; the store's busy timeout is 5 s.
- Two fills at once: 20 rows, no gig twice; one reports 20 added, the other 0 added and 20 `already-queued`. Both are stored.

## Summary
24 supported, 3 failed, 2 absent — evidence only, no verdict.
