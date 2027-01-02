skill_invoked: skills/verify/SKILL.md

# Verify, round 3: plt-08-application-snapshot

Code: PR 704 at `3c12025b`, read as one diff against `dev` (`5f9d63b6`). Paths are relative to
the repository root. `snapshot.test` is `src/lib/store/__tests__/application-snapshot.test.ts`;
`tool.test` is `src/mcp/__tests__/record-application-config.test.ts`; `loop.test` is
`src/lib/apply/__tests__/apply-loop.test.ts`; `merge.test` is
`src/lib/store/__tests__/gig-merges.test.ts`. "Probe" is a throwaway test with invented data,
run in a throwaway worktree (this head merged with PR 705) and deleted afterwards. PR 705 does
not change the apply loop or the copy code.

## Verify Evidence

### Acceptance Criteria

- **[supported]** AC-1: Given a live send, when the gig's rate, description and level change later, then the stored snapshot is byte for byte the same.
  Artifact: `snapshot.test:77`.
- **[supported]** AC-2: Given an import, a tracker row, an undated row or `markApplicationSent()`, when it is stored, then `snapshot_json` is null.
  Artifact: `snapshot.test:312-336`.
- **[supported]** AC-3: Given a live record without a resume or ask, when the tool answers, then the application is stored and `missing` names both; with `payAsked: "not-asked"` the ask is complete.
  Artifact: `tool.test:55`, `tool.test:62`.
- **[supported]** AC-4: Given a stored resume and a tailored one, when a send is recorded, then the snapshot has the id and the SHA-256 of the exact file.
  Artifact: `snapshot.test:153`, `snapshot.test:168`, `loop.test:209`.
- **[supported]** AC-5: Given a second call with an ask, when the first had none, then only the ask is filled; with `correct: true` a wrong resume is replaced and the correction is listed.
  Artifact: `snapshot.test:191`, `snapshot.test:209`.
- **[supported]** AC-6: Given a row created by a confirmation mail an hour ago, when the live record arrives, then it gets a snapshot; for a row of last week, `missing` names `snapshot`.
  Artifact: `tool.test:101`.
- **[supported]** AC-7: Given two applied gigs of which only the duplicate has a snapshot, when they are merged, then the active application has it.
  Artifact: `src/lib/store/gig-merges.ts:127-133`, `merge.test:86`.
- **[supported]** AC-8: Given a posting of 150,000 characters or an ask of 0, when a live send is recorded, then the application is stored, and the answer names what was cut or left out.
  Artifact: `tool.test:121`, `tool.test:129`, `snapshot.test:121`.
- **[supported]** AC-9: Given a resume file that is replaced while the form is filled, when the send is recorded, then the hash is that of the uploaded bytes.
  Artifact: `loop.test:209`, `src/lib/apply/__tests__/submit-policy.test.ts:275`.
- **[supported]** AC-10: Given a run that closes its page as `filled` or `needs-human`, when it ends, then no readable copy is left; also through the scheduled run.
  Artifact: `loop.test:290` checks that the page was closed, that the upload came from the private folder and that nothing is left. `loop.test:304` does it through `runDailyApply()`.
- **[supported]** AC-11: Given a copy left by a run that crashed, when the next run starts, then it is deleted.
  Artifact: `src/lib/apply/apply-loop.ts:289`, `loop.test:395`. The test calls `runNextApplication()`, not the scheduled run. Probe through `runDailyApply()`: with the interrupted item still in the queue the copy is deleted; with an empty queue it stays (C-4).
- **[supported]** AC-12: Given a temp folder that cannot be written, when a stored resume is needed, then no file is uploaded, nothing is submitted, and the run is `needs-human`.
  Artifact: `src/lib/apply/apply-loop.ts:434-441`, `loop.test:411`. It checks that no browser was opened and no application was recorded.
- **[supported]** AC-13: Given a resume file that cannot be read, when a send is recorded, then it succeeds with a null hash and a warning.
  Artifact: `snapshot.test:177`. This is recording. The apply loop itself now stops before it opens a page, as REWORK 2 asks.
- **[supported]** AC-14: Given an existing database without the column, when it is opened, then the column is added and old rows stay null.
  Artifact: `snapshot.test:344`.
- **[supported]** AC-15: Given the finished change, when `npm test` and `npm run typecheck` and `npm run eval:apply` run, then all pass.
  Artifact: the command results below.
- **[absent]** AC-16 (LIVE, first day): the number of applications really sent equals the number of new rows with a snapshot.
  Artifact: none. Not deployed.
- **[absent]** AC-17 (LIVE): new live applications carry snapshots, and at least 90% are complete after seven days.
  Artifact: none. Not deployed.

### REWORK items (first)

- **[supported]** RW-1 (F1): a live call captures for a row sent within 24 hours; an older one gets `"snapshot"` in `missing`.
  Artifact: `snapshot.test:282`, `snapshot.test:290`, `tool.test:91`, `tool.test:101`.
- **[supported]** RW-2 (F2): a merge keeps the snapshot; if both have one, the active application keeps its own.
  Artifact: `merge.test:86`, undo included.
- **[supported]** RW-3 (F3): a value that cannot be stored never stops the record.
  Artifact: `tool.test:121`, `tool.test:129`, `tool.test:137`.
- **[supported]** RW-4 (F5): the hash is of the uploaded bytes.
  Artifact: `src/lib/apply/apply-loop.ts:566`, `src/lib/apply/submit-runner.ts:131`, `loop.test:209`.
- **[supported]** RW-5 (F6): another resume without `correct` changes nothing and the answer says so.
  Artifact: `snapshot.test:251`, `snapshot.test:274`, `tool.test:143`.

### REWORK 2 items

- **[supported]** RW2-1a: the copy is deleted when the page is closed, whatever the outcome.
  Artifact: `src/lib/apply/apply-loop.ts:323-324`, `loop.test:290`, `loop.test:304`.
- **[supported]** RW2-1b: only a page that is really left open for a person keeps its copy.
  Artifact: `src/lib/apply/apply-loop.ts:519`, `:524`; `loop.test:329`, `:343`, `:351`. Probe with a real local Chromium page: the copy goes when the page closes and when the browser closes.
- **[supported]** RW2-1c: one private folder, folder 700, files 600.
  Artifact: `src/lib/apply/resume-copies.ts`, `writeResumeCopy()`; `loop.test:312`, which starts with a folder open to others.
- **[supported]** RW2-1d: a run first deletes copies that no open page needs.
  Artifact: `src/lib/apply/apply-loop.ts:289`, `loop.test:395`. True for every run that enters the apply loop, see C-4.
- **[supported]** RW2-2: without a readable copy nothing is uploaded or sent, the run is `needs-human` with the reason, and the encrypted file is never uploaded.
  Artifact: `src/lib/apply/apply-loop.ts:434-442`, `:566`; `loop.test:411` for both causes. The only upload path of a stored resume is now the copy.
- **[supported]** RW2-3: after a merge the resume and the snapshot name the same one.
  Artifact: `src/lib/store/gig-merges.ts:127-133`, `merge.test:109`, undo included.

### DO NOT items

- **[supported]** DN-1: no capture for imports, tracker sync, inbox follow-ups, drafts marked as sent, `markApplicationSent()` or `recordUndatedApplication()`.
  Artifact: `snapshot.test:312-336`.
- **[supported]** DN-2: old rows are not filled.
  Artifact: `snapshot.test:303`.
- **[supported]** DN-3: a record is not refused because something is missing.
  Artifact: `tool.test:55`, `tool.test:153`.
- **[supported]** DN-4: posting text and asks are not logged.
  Artifact: `src/mcp/tools/applications.ts`, the warnings name the argument and the rule only. By reading. The new `needs-human` reasons carry no path: `loop.test:411`.
- **[failed]** DN-5: files that plt-01 to plt-07 change are not edited.
  Artifact: `src/lib/apply/__tests__/submit-policy.test.ts` (plt-07) and `src/lib/apply/__tests__/pacing.test.ts` (plt-01, plt-05) are edited. Tests only. The three files the story names are untouched.

### Fallback Claims

Claims of the pull request, the document and the developer.

- **[supported]** C-1: two runs at once do not clear each other's copies.
  Artifact: `src/lib/apply/resume-copies.ts:93`. Another live process: `loop.test:395`. Same process, probe: a second run started and ended while the first was uploading; the first copy stayed, both were submitted, none was left.
- **[supported]** C-2: a copy is not deleted while an upload still uses it.
  Artifact: `src/lib/apply/apply-loop.ts:323` runs only after the engine has returned.
- **[failed]** C-3: a page left open for a person keeps its copy.
  Artifact: not in one short window. `src/lib/apply/apply-loop.ts:323` gives up the claim on a T3 copy before `recordApplyResult()` marks the item as parked, and `raiseCheckIssue()` is awaited in between. Probe: a clean-up in that window deleted the copy of a tab that was waiting for a person.
- **[failed]** C-4: every run first deletes copies that no open page needs (`docs/application-snapshot.md:50`).
  Artifact: `src/scheduler/daily-apply.ts` enters the loop only when an item can be claimed. Probe: a scheduled run with an empty queue left the copy. The pull request text says so; the document does not.
- **[supported]** C-5: a T3 copy is deleted by the first later run once the item no longer waits, the tab is reused or a day has passed.
  Artifact: `src/lib/apply/resume-copies.ts:100`, `loop.test:367`, `:377`, `:386`.
- **[supported]** C-6: this pull request and PR 705 merge together without conflict and with tests passing.
  Artifact: `3c12025b` merged with `886d2463`: `gig-merges.ts` merges by itself, no conflict. Typecheck exit 0. Test results below.

### Command/Test Results

Run on the pull request head.

- **[supported]** `npm test`
  Artifact: exit 0; 405 files passed, 1 skipped; 5010 tests passed, 3 skipped.
- **[supported]** `npm run typecheck`
  Artifact: exit 0.
- **[supported]** `npm run eval:apply`
  Artifact: exit 0.
- **[supported]** CI on the pull request
  Artifact: job 161400719904, success on this head.
- **[supported]** The test suite on the merge with PR 705
  Artifact: in two parts. The full run had no failed test (404 files, 5010 tests passed) but ended with exit 1: the test runner lost contact with two workers on a busy machine (`Timeout calling "onTaskUpdate"`), so `runner.test.ts` and `ops-tools.test.ts` did not report. Both were run again with `gig-merges`, `reopen-returned` and `apply-loop`: exit 0, 204 passed.

## Summary

39 supported, 3 failed, 2 absent: evidence only, no verdict.
