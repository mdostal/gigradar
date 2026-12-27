skill_invoked: skills/verify/SKILL.md

# Verify, round 2: plt-08-application-snapshot

Code: PR 704 at `348dfa8c`. Paths are relative to the repository root. `snapshot.test` is
`src/lib/store/__tests__/application-snapshot.test.ts`; `tool.test` is
`src/mcp/__tests__/record-application-config.test.ts`; `loop.test` is
`src/lib/apply/__tests__/apply-loop.test.ts`. "Probe" is a throwaway test that was run on
this commit with invented data and then deleted.

## Verify Evidence

### Acceptance Criteria

- **[supported]** AC-1: Given a live send, when the gig's rate, description and level change later, then the stored snapshot is byte for byte the same.
  Artifact: `snapshot.test:77`. It compares the raw column text.
- **[supported]** AC-2: Given an import, a tracker row, an undated row or `markApplicationSent()`, when it is stored, then `snapshot_json` is null.
  Artifact: `snapshot.test:312-336`.
- **[supported]** AC-3: Given a live record without a resume or ask, when the tool answers, then the application is stored and `missing` names both; with `payAsked: "not-asked"` the ask is complete.
  Artifact: `tool.test:55`, `tool.test:62`.
- **[supported]** AC-4: Given a stored resume and a tailored one, when a send is recorded, then the snapshot has the id and the SHA-256 of the exact file.
  Artifact: `snapshot.test:153`, `snapshot.test:168`, `loop.test:210`.
- **[supported]** AC-5: Given a second call with an ask, when the first had none, then only the ask is filled; with `correct: true` a wrong resume is replaced and the correction is listed.
  Artifact: `snapshot.test:191`, `snapshot.test:209`.
- **[supported]** AC-6: Given a row created by a confirmation mail an hour ago, when the live record arrives, then it gets a snapshot; for a row of last week, `missing` names `snapshot`.
  Artifact: `tool.test:101`. It makes the row through the real inbox path and checks both ages.
- **[supported]** AC-7: Given two applied gigs of which only the duplicate has a snapshot, when they are merged, then the active application has it.
  Artifact: `src/lib/store/gig-merges.ts:128`, `src/lib/store/__tests__/gig-merges.test.ts:86`. No test gives the two applications different resumes, see C-4.
- **[supported]** AC-8: Given a posting of 150,000 characters or an ask of 0, when a live send is recorded, then the application is stored, and the answer names what was cut or left out.
  Artifact: `tool.test:121`, `tool.test:129`.
- **[supported]** AC-9: Given a resume file that is replaced while the form is filled, when the send is recorded, then the hash is that of the uploaded bytes.
  Artifact: `loop.test:210`. The page now reads the file at submit, after the replacement, and the hash is compared with those bytes. `src/lib/apply/__tests__/submit-policy.test.ts:275` does the same for the adapters.
- **[supported]** AC-10: Given a resume file that cannot be read, when a send is recorded, then it succeeds with a null hash and a warning.
  Artifact: `snapshot.test:177`. For what the apply loop then uploads, see C-3.
- **[supported]** AC-11: Given an existing database without the column, when it is opened, then the column is added and old rows stay null.
  Artifact: `snapshot.test:344`, `src/lib/store/db.ts:275`.
- **[supported]** AC-12: Given the finished change, when `npm test` and `npm run typecheck` and `npm run eval:apply` run, then all pass.
  Artifact: the command results below.
- **[absent]** AC-13 (LIVE, first day): the number of applications really sent equals the number of new rows with a snapshot.
  Artifact: none. Not deployed.
- **[absent]** AC-14 (LIVE): new live applications carry snapshots, and at least 90% are complete after seven days.
  Artifact: none. Not deployed.

### REWORK items

- **[supported]** RW-1 (F1): a live call captures for a row without a snapshot sent within 24 hours; an older row gets `"snapshot"` in `missing`; `missing` is never empty without a snapshot.
  Artifact: `src/lib/store/applications.ts:484`, `src/mcp/tools/applications.ts:68`, `snapshot.test:282` (23 and 25 hours), `snapshot.test:290` (status change), `tool.test:91`, `tool.test:101`.
- **[supported]** RW-2 (F2): a merge keeps the snapshot; if both have one, the active application keeps its own.
  Artifact: `src/lib/store/gig-merges.ts:128`, `src/lib/store/__tests__/gig-merges.test.ts:86`. Undo is checked too.
- **[supported]** RW-3 (F3): a value that cannot be stored never stops the record; long text is cut and marked, a bad ask is left out and named.
  Artifact: `src/mcp/tools/applications.ts:199`, `tool.test:121`, `tool.test:129`, `tool.test:137`, `snapshot.test:121`.
- **[supported]** RW-4 (F5): the hash is of the uploaded bytes, not of a second read.
  Artifact: `src/lib/apply/apply-loop.ts:552-566`, `src/lib/apply/submit-runner.ts:131`, `loop.test:210`, `src/lib/apply/__tests__/submit-policy.test.ts:275`.
- **[supported]** RW-5 (F6): another resume without `correct` changes neither `resume_used` nor the snapshot, and the answer says so.
  Artifact: `src/lib/store/applications.ts:464-492`, `snapshot.test:251`, `snapshot.test:274`, `tool.test:143`.

### DO NOT items

- **[supported]** DN-1: no capture for imports, tracker sync, inbox follow-ups, drafts marked as sent, `markApplicationSent()` or `recordUndatedApplication()`.
  Artifact: `snapshot.test:312-336`. The callers that pass a snapshot are still only the tool, `submit-runner.ts` and the submit path of `apply-loop.ts`.
- **[supported]** DN-2: old rows are not filled, and nothing is filled later from today's posting.
  Artifact: `snapshot.test:303`, `snapshot.test:191`. The 24 hour exception is RW-1.
- **[supported]** DN-3: a record is not refused because something is missing.
  Artifact: `tool.test:55`, `tool.test:153`.
- **[supported]** DN-4: posting text and asks are not logged.
  Artifact: `src/mcp/tools/applications.ts:215-221`: warnings give the argument name and the rule, not the value. By reading; no test captures log output.
- **[failed]** DN-5: files that plt-01 to plt-07 change are not edited.
  Artifact: `src/lib/apply/__tests__/submit-policy.test.ts` is in the plt-07 file list and is edited again. The new test belongs there. The three files the story names are untouched.

### Fallback Claims

Claims of the pull request text, the code comments and the new document.

- **[supported]** C-1: the readable copy is private.
  Artifact: `src/lib/apply/apply-loop.ts:563-565`. Probe: file mode 600, folder mode 700. No test checks the modes.
- **[failed]** C-2: the copy is deleted after the run unless a filled page is left for a person to finish.
  Artifact: `src/lib/apply/apply-loop.ts:313` looks at the status only. `src/lib/apply/engine/run.ts:592-594` closes the page of every run that is not handed off. Probe: `needs-human` and `filled` without a hand-off, and `needs-human` through `runDailyApply()`: each time the page was closed and one readable copy stayed. `loop.test:241` pins the leftover, but never checks that a page is open; in its own fixture the page was closed.
- **[failed]** C-3: a stored resume that can be read is uploaded as a readable copy.
  Artifact: `src/lib/apply/apply-loop.ts:567-569` catches a failure to write the copy together with a failure to read the resume. Probe with a missing temporary folder: the `.enc` file was uploaded and the application was recorded as `submitted`.
- **[failed]** C-4: the row and its snapshot never name two resumes (`src/lib/store/applications.ts:409`).
  Artifact: true for `recordApplication()`. Not after a merge: `src/lib/store/gig-merges.ts:129` copies the snapshot and leaves `resume_used`. Probe: the row named one resume and its snapshot another.
- **[failed]** C-5: the system clears a copy that is left.
  Artifact: `src/lib/apply/apply-loop.ts:563` uses `os.tmpdir()`, which follows `TMPDIR`. Nothing clears a `TMPDIR` that points to an ordinary folder, and no code in the repository sweeps `gigradar-resume-*`.

### Command/Test Results

Run on the pull request head.

- **[supported]** `npm test`
  Artifact: exit 0; 405 files passed, 1 skipped; 4993 tests passed, 3 skipped.
- **[supported]** `npm run typecheck`
  Artifact: exit 0.
- **[supported]** `npm run eval:apply`
  Artifact: exit 0.
- **[absent]** CI on the pull request
  Artifact: job 161366917951 shows as failed, but no runner picked it up in 15 minutes, so no step ran. It says nothing about the code.

## Summary

25 supported, 5 failed, 3 absent: evidence only, no verdict.
