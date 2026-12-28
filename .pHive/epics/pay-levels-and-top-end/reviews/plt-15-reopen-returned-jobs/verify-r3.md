skill_invoked: skills/verify/SKILL.md

Story: plt-15-reopen-returned-jobs, round 3 (PR 705). Commit checked: 4abcb11ec7dff19c9e44a698fba3e021dd6bd627.
Scope: the diff 886d2463..4abcb11e in full (one condition in `src/lib/store/gigs.ts`, two tests, three cases) and what it can affect. "As round 2" means: evidence in verify-r2.md, and this diff does not touch it. In `gigs.ts` every line after 503 has moved down by 2.
"Probe" means a throwaway test written by the reviewer and run on a copy of that commit outside the repository, then deleted. All probe data was invented.
`closed` stands for `src/lib/sources/__tests__/closed-page-reopen.test.ts`, `gigs.ts` for `src/lib/store/gigs.ts`.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1 to AC-3: scan-closed gig reopens; a row that came back earlier reopens; a person's archive or ignore stays.
  Artifact: as round 2 (3 claims). The changed branch can only refuse more than before, never open more.
- **[supported]** AC-4: Given a gig with an application on record, when it is seen again, then it never becomes `new`.
  Artifact: `gigs.ts:503-511`; the `withdrawn` branch takes its status from the stage on record only. Probe: 140 returning applied gigs, all `applied`, none `new`.
- **[supported]** AC-5 to AC-9: said closed stays closed in a list; older notes tell the kind; page-reading sources need a page; a merge carries the kind; an open page reopens.
  Artifact: as round 2 (5 claims).
- **[supported]** AC-10: Given an applied gig that a scan closed and a person then archived with a note, when it is seen again, then status and note do not change.
  Artifact: `gigs.ts:504-505`; test `closed:253`. This claim failed in round 2. Mutation: without the new condition that test fails. Probe: 10 notes, 3 sources, both kinds of closing, `closed_as` set or empty (120 cases, 3 open page readings each); every note and status stayed. Without the condition all 120 fail. The notes included an empty one, the scan's sentence with words before or after it, a shortened one, and the sentence for unapplied gigs.
- **[supported]** AC-11 to AC-13: one active queue row; the refusal text with and without an application.
  Artifact: as round 2 (3 claims).
- **[supported]** AC-14: Given the finished change, when `npm test` and `npm run typecheck` and `npm run eval:apply` run, then all pass.
  Artifact: see Command/Test Results.
- **[absent]** AC-15: LIVE (text reworded after round 2).
  Artifact: none, not deployed. The new text can be measured; see `live_criterion` in review-r3.yaml for how to count W.

### REWORK items
- **[supported]** R-1 to R-5, R-7 to R-10.
  Artifact: as round 2 (9 claims).
- **[supported]** R-6: A choice by a person or an agent, also on a `withdrawn` gig, and its note stay after a new sighting (F2).
  Artifact: as AC-10. Failed in round 2. The documented limit for an older archive without a note still applies (`docs/ARCHITECTURE.md`, Availability).
- **[supported]** R-11 (REWORK 4): The `withdrawn` branch checks that the note is the scan's own.
  Artifact: `gigs.ts:504-505`.
- **[supported]** R-12 (REWORK 4): The exact notes the scan wrote for applied gigs, old and new, are accepted, and the case has a test.
  Artifact: tests `closed:253`, `closed:264`; and `closed:221`, `closed:231`, where the scan code itself writes the note. History: the sentence was added in 32b1f2fc ("disappeared from") and generalised in ac137d06 ("was marked closed on"); its text never changed otherwise. Probe: 35 source names (every kind on the live install, plus one with spaces, brackets and a dash, and one that contains the sentence itself), missing and said closed, with and without `closed_as`: 140 of 140 accepted. The commit holds test and fix together, so the order "test first" cannot be shown; the mutation shows the test is red without the fix.

### DO NOT items
- **[supported]** DO-NOT-1: Do not reopen what a person or an agent archived or ignored. Artifact: as AC-10. Failed in round 2.
- **[supported]** DO-NOT-2 and DO-NOT-3. Artifact: as round 2 (2 claims).

### Fallback Claims
- **[supported]** Upgrade without a backfill; waiting older rows share 3 page reads per scan. Artifact: as round 2 (2 claims).

### Command/Test Results
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[supported]** `npm test`: all 407 files accounted for; 5022 tests passed, 3 skipped, none failed. The full run (3 workers, busy machine) ended in exit 1: 405 files passed, 1 skipped, and a worker timeout ("onTaskUpdate") left `src/mcp/__tests__/ops-tools.test.ts` unfinished. That file passed on its own (24 tests, exit 0). CI on the same commit passed.

### Live store check (read-only, counts only)
- Withdrawn rows with outcome source `scan`: 5. The new check accepts 1 and refuses 4.
- The 4 refused notes all read "Posting closed". A person did not write them and a scan did not either: the application-due rule does (`src/lib/store/application-due.ts:313`), and it signs with source `scan`. All 4 also have a "posting closed" event from their board, so `stageBeforeScanExpiry()` kept them closed before this commit too. The check changes nothing for any stored row today.
- Withdrawn rows with no outcome source: 216, of which 155 carry the scan's sentence and match it exactly. They stay closed under the accepted limit.
- Every stored note that begins with "Listing" is one of the scan's two sentences. All 33 stored source names are lower-case letters, digits and dashes.

## Summary
34 supported, 0 failed, 1 absent — evidence only, no verdict.
