skill_invoked: skills/verify/SKILL.md

Story: plt-15-reopen-returned-jobs (PR 702). Commit checked: 5f9d63b6 (all three W0 stories merged).
"Probe" means a throwaway test written by the reviewer, run against that commit from outside the repository, then deleted. All probe data was invented.
`reopen` stands for `src/lib/store/__tests__/reopen-returned.test.ts`.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: Given a gig archived by a scan as `expired_unapplied`, when a scan sees it again, then its status is `new` and the outcome fields are empty.
  Artifact: `src/lib/store/gigs.ts:464`, `gigs.ts:479-502`; test `reopen:36` asserts status and all three outcome fields.
- **[supported]** AC-2: Given such a gig that came back in an earlier scan, when it is seen once more, then it is reopened too.
  Artifact: `gigs.ts:480` (reads how the row was closed, not `unavailable_since`); test `reopen:42` builds the old row state with SQL.
  Limit: a row whose `outcome_source` is NULL stays closed (probe N). Rows closed before that column was added on 2026-12-16 have this shape, and `src/lib/store/db.ts:127` adds the column without a backfill.
- **[failed]** AC-3: Given a gig that a person archived or ignored, when a scan sees it, then its status does not change.
  Artifact: `gigs.ts:867-872` takes over the outcome source only for `expired_unapplied`. Probe M: application on record, scan closes it as `withdrawn`, a person then sets `archived` with a note, next sighting: status `applied`, note erased. It needs `applicationDue.closeWhenPostingCloses` to be on (off by default).
  The tests `reopen:68`, `:76`, `:83` and `:92` pass, but use only gigs without an application, so they do not prove the criterion for all gigs. `ignored` holds in every case tried.
- **[supported]** AC-4: Given a gig with an application on record, when it is seen again, then it never becomes `new`.
  Artifact: `gigs.ts:490-498`, `src/lib/store/application-stages.ts:133-142`; tests `reopen:109`, `:117`, `:124`, `:136`. Probe E: an applied duplicate merged with a scan-closed gig, in both directions, ends as `applied`.
- **[supported]** AC-5: Given a stored record that is closed, when the submit check runs, then it refuses and names the way to reopen it.
  Artifact: `src/lib/apply/autofire.ts:364-371`; test `src/lib/apply/__tests__/autofire.test.ts:552`. The test calls `evaluateSubmitFit()`; `evaluateAutoFire()` uses the same `listingProblems()`.
- **[supported]** AC-6: Given the finished change, when `npm test` and `npm run typecheck` and `npm run eval:apply` run, then all pass.
  Artifact: `test.log`, `typecheck.log`, `eval.log`, each ending in `exit 0`.
- **[absent]** AC-7: LIVE: after one full scan, no gig is archived by a scan as `expired_unapplied` while its last sighting is newer than its closing. The number of reopened gigs is recorded.
  Artifact: none. Not deployed yet, and no baseline count is recorded.

### DO items
- **[supported]** DO-1: When a gig is seen again and the scan itself archived it as `expired_unapplied`, set the status to `new` and clear the three outcome fields.
  Artifact: `gigs.ts:501`; test `reopen:36`.
- **[supported]** DO-2: Use the same condition for rows that came back in an earlier scan, so old rows heal on their next sighting.
  Artifact: `gigs.ts:479-502`; test `reopen:42`. Same limit as AC-2.
- **[supported]** DO-3: A gig with an application on record never becomes `new`. Restore an applied gig that a scan closed only if its earlier stage is on record.
  Artifact: `gigs.ts:493-498`, `application-stages.ts:133-142`; tests `reopen:124`, `:136`, `:150`. This holds for scans. `setStatus(key, "new")` does make such a gig `new` (probe C, see review finding F3).
- **[supported]** DO-4: Make the submit refusal say that the stored record is closed, and that a posting seen live can be reopened with `update_gig_status`.
  Artifact: `autofire.ts:368-370`; test `autofire.test.ts:552`. Following the text works: `gigs.ts:869` clears `unavailable_since`; test `reopen:175`.

### DO NOT items
- **[failed]** DO-NOT-1: Do not reopen what a person or an agent archived or ignored.
  Artifact: probe M (AC-3), and the first author-reported gap below.
- **[failed]** DO-NOT-2: Do not reopen a gig that its source lists as closed.
  Artifact: it holds only when the source returns `closed: true` on that same scan (`gigs.ts:701`, test `reopen:57`). Two shipped sources learn "closed" from a detail page that they do not read on every scan:
  - `src/lib/sources/fractionaljobs.ts:446` never reads the page of an archived gig, and `:609` drops a closed listing instead of marking it. Probe A, real source code and the repository's own closed-page fixture, six scans of one closed listing: `archived, new, archived, new, archived, new`.
  - `src/lib/sources/linkedin-repost.ts:172` stops reading pages when the budget is used up. Probe B: a closed posting that falls outside the budget on the next scan goes from `archived` to `new`.
- **[supported]** DO-NOT-3: Do not send anything while the stored record is closed.
  Artifact: `autofire.ts:171-173` and `:366`, `src/lib/store/applications.ts:1200-1203`; test `autofire.test.ts:552`. The queue passes over such rows too (`src/lib/apply/queue.ts:631`, plt-01).

### Fallback Claims
- **[supported]** Author-reported gap: an older gig that the scan closed and a person then archived again without a reason reopens once.
  Artifact: probe F: the old row reopens, and after a new archive by a person it stays closed (`gigs.ts:872`). It contradicts DO-NOT-1. Such a row is identical to one that only the scan closed, so no stored fact can separate them.
- **[supported]** Author-reported gap: gigs archived by the 30-day pass stay closed.
  Artifact: `src/lib/store/maintenance.ts:91-92`; probe G. It agrees with the DO wording ("the scan itself archived it"). The pass stores its outcome source as `manual`, although no person decided.

### Command/Test Results
- **[supported]** `npm run typecheck`
  Artifact: `typecheck.log`, `exit 0`.
- **[supported]** `npm test`
  Artifact: `test.log`: 405 files passed, 1 skipped; 4976 tests passed, 3 skipped; `exit 0`. `reopen-returned.test.ts` 22 passed, `autofire.test.ts` 46 passed.
- **[supported]** `npm run eval:apply`
  Artifact: `eval.log`, `exit 0`.

## Summary
15 supported, 3 failed, 1 absent — evidence only, no verdict.
