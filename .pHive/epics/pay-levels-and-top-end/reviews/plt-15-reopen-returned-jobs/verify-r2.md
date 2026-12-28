skill_invoked: skills/verify/SKILL.md

Story: plt-15-reopen-returned-jobs, round 2 (PR 705). Commit checked: 886d2463, all three commits read as one diff against 5f9d63b6.
"Probe" means a throwaway test written by the reviewer, run on a copy of that commit outside the repository, then deleted. All probe data was invented.
`closed` stands for `src/lib/sources/__tests__/closed-page-reopen.test.ts`, `reopen` for `src/lib/store/__tests__/reopen-returned.test.ts`, `gigs.ts` for `src/lib/store/gigs.ts`.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: Given a gig archived by a scan as `expired_unapplied`, when a scan sees it again, then its status is `new` and the outcome fields are empty.
  Artifact: `gigs.ts:489-514`; tests `reopen:36`, `closed:159`. AC-5 and AC-7 narrow this criterion for gigs that were said closed.
- **[supported]** AC-2: Given such a gig that came back in an earlier scan, when it is seen once more, then it is reopened too.
  Artifact: `gigs.ts:490`; tests `reopen:42` and the older-row test with three source names. Upgrade probe: a database written by the old code, opened by this commit; the row of a source that reads no pages opens on the next list.
- **[supported]** AC-3: Given a gig that a person archived or ignored, when a scan sees it, then its status does not change.
  Artifact: `gigs.ts:955-956`. Probe: 24 cases (missing or said closed; with or without an application; archived, archived with a note, ignored, archived by an agent, an outcome set by hand, set to new and then archived), each followed by a page reading that shows the gig open. All kept status, source and note.
- **[supported]** AC-4: Given a gig with an application on record, when it is seen again, then it never becomes `new`.
  Artifact: `gigs.ts:497-509`; tests `closed:221`, `closed:231`, and the "never becomes new" group in `reopen`.
- **[supported]** AC-5: Given a gig whose source page said closed, when six more scans see it in the list without reading its page, then it stays archived in all six.
  Artifact: `gigs.ts:495`; tests `closed:96` (FractionalJobs) and `closed:456` (LinkedIn). In both, the page is asked for but fails, is not the posting, or is out of budget; the list alone is what the store sees.
- **[supported]** AC-6: Given a gig closed before this change whose note says it disappeared, when a scan of any source sees it again, then it is reopened; with a note that says it was marked closed, it is not.
  Artifact: `gigs.ts:525-532`; older-row tests in `reopen`, `closed:185`. Upgrade probe confirms both halves. "Any source" is limited by AC-7.
- **[supported]** AC-7: Given an old closing with a disappeared note on a source that reads pages, when the gig is only seen in a list, then it stays closed until its page shows it open.
  Artifact: `gigs.ts:531`, `src/lib/sources/source.ts:71-77`; tests `closed:168`, `closed:490`. Upgrade probe confirms it.
- **[supported]** AC-8: Given a merge that copies a scan's closing from one gig to the other, when it is done, then the closing kind is copied too.
  Artifact: `src/lib/store/gig-merges.ts:123-124`; tests `closed:295`, `:309`, `:320`, `:334`, `:343`.
- **[supported]** AC-9: Given such a gig, when a later reading of its page shows it open, then it is reopened.
  Artifact: `gigs.ts:468-469`; tests `closed:107`, `closed:470`. Probe through `runRadar()`: open, closed, page fails, closed, open gives `new, archived, archived, archived, new`, so the runner keeps the page reading.
- **[failed]** AC-10: Given an applied gig that a scan closed and a person then archived with a note, when it is seen again, then status and note do not change.
  Artifact: `gigs.ts:503-509`. It holds for a choice made after this change (tests `closed:245`, `closed:253`, and the AC-3 probe). It fails for a choice made before it. Upgrade probe: a `withdrawn` row whose note a person had replaced, on `fractionaljobs` and on `linkedin`, stays closed from the list, but becomes `applied` with its note erased as soon as its page is read as open. The accepted limit covers only an archive without a reason. No test covers this case.
- **[supported]** AC-11: Given a queue row parked because its gig was closed, when the gig reopens, then exactly one active row exists.
  Artifact: `src/lib/store/queue-revive.ts:12-22`; tests `closed:367`, `:384`, `:392`, `:398`, `:412`.
- **[supported]** AC-12: Given a closed record with an application, when the submit check runs, then the refusal does not suggest reopening.
  Artifact: `src/lib/apply/autofire.ts:364-372`, `:404`; test `closed:264`.
- **[supported]** AC-13: Given a stored record that is closed, when the submit check runs, then it refuses and names the way to reopen it.
  Artifact: `autofire.ts:371-372`; test `closed:272`.
- **[supported]** AC-14: Given the finished change, when `npm test` and `npm run typecheck` and `npm run eval:apply` run, then all pass.
  Artifact: see Command/Test Results.
- **[absent]** AC-15: LIVE: after one full scan, no gig is archived by a scan as `expired_unapplied` while its last sighting is newer than its closing, except gigs whose source said closed. The number of reopened gigs is recorded.
  Artifact: none, not deployed. See review-r2.yaml, `live_criterion`, for wording that can be measured.

### REWORK items
- **[supported]** R-1: Two closings told apart and stored. Artifact: `gigs.ts:612`, `:693-694`, `src/lib/store/schema.ts:227`.
- **[supported]** R-2: A small share of the page budget, oldest reading first. Artifact: `src/lib/sources/fractionaljobs.ts:443-458`, `src/lib/sources/linkedin-repost.ts:149-160`, `gigs.ts:557-571`; test `closed:135` (3 of 15 at most, a failed page passes its turn on).
- **[supported]** R-3: The stored note tells the kind of an older row; a note that tells neither counts as said closed. Artifact: `gigs.ts:525-532`; tests `closed:196`, `reopen` (four notes that keep the row closed).
- **[supported]** R-4: An old "disappeared" note proves nothing for a source that reads pages. Artifact: as AC-7.
- **[supported]** R-5: A merge carries the closing kind. Artifact: as AC-8.
- **[failed]** R-6: A choice by a person or an agent, also on a `withdrawn` gig, and its note stay after a new sighting (F2). Artifact: as AC-10; it holds for every choice made after this change.
- **[supported]** R-7: The refusal names the way to reopen only when no application is on record (F3). Artifact: as AC-12.
- **[supported]** R-8: The parked queue row is active again, once (F4). Artifact: as AC-11.
- **[supported]** R-9: Each case has a test that runs the real source code on a stored page (F7). Artifact: `closed`, whole file. One test, `closed:126`, still sets `closed: true` by hand; `closed:107` covers the same reading with real pages.
- **[supported]** R-10: The accepted limits are in the docs. Artifact: `docs/ARCHITECTURE.md:77-81`.

### DO NOT items
- **[failed]** DO-NOT-1: Do not reopen what a person or an agent archived or ignored. Artifact: as AC-10, only for rows from before this change.
- **[supported]** DO-NOT-2: Do not reopen a gig that its source lists as closed. Artifact: `gigs.ts:783`, `:495`; `closed:96`, `:107`, `:456`. Limit: a gig that was only missing opens from the list, as the spec says. Probe: when its page in fact says closed, it is `new` for one scan, then closed, and stays closed.
- **[supported]** DO-NOT-3: Do not send anything while the stored record is closed. Artifact: `autofire.ts:364-372`, `src/lib/store/applications.ts:1200-1203`.

### Fallback Claims
- **[supported]** Upgrade: two nullable columns, no backfill. Artifact: `src/lib/store/db.ts:170-171`. Upgrade probe: 15 old rows kept, integrity check ok, a second open changes nothing.
- **[supported]** Waiting older rows share the 3 page reads per scan. Artifact: as R-2. The share is per source, and it is taken only by gigs that are in the list of that scan.

### Command/Test Results
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[supported]** `npm test`: exit 0; 406 files passed, 1 skipped; 5019 tests passed, 3 skipped (run with 4 workers). A first run with the default workers on the overloaded machine ended in exit 1: worker timeouts ("onTaskUpdate") left two test files unfinished, and no test failed. Those two files passed on their own (49 tests). CI on the same commit passed.

## Summary
29 supported, 3 failed, 1 absent — evidence only, no verdict.
