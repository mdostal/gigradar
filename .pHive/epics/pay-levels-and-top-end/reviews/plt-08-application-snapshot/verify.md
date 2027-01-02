skill_invoked: skills/verify/SKILL.md

# Verify: plt-08-application-snapshot

Code: PR 698, read in the merged commit `5f9d63b6` that also holds plt-01 and plt-15.
Paths are relative to the repository root. `snapshot.test` is
`src/lib/store/__tests__/application-snapshot.test.ts`; `tool.test` is
`src/mcp/__tests__/record-application-config.test.ts`.

## Verify Evidence

### Acceptance Criteria

- **[supported]** AC-1: Given a live send, when the gig's rate, description and level change later, then the stored snapshot is byte for byte the same.
  Artifact: `snapshot.test:75-97`. It compares the raw column text before and after a second scan and a new level, and again after a repeated call.
- **[supported]** AC-2: Given an import, a tracker row, an undated row or `markApplicationSent()`, when it is stored, then `snapshot_json` is null.
  Artifact: `snapshot.test:247-277`. Drafts marked as sent and inbox confirmations are covered too.
- **[supported]** AC-3: Given a live record without a resume or ask, when the tool answers, then the application is stored and `missing` names both; with `payAsked: "not-asked"` the ask is complete.
  Artifact: `tool.test:54-70`.
- **[supported]** AC-4: Given a stored resume and a tailored one, when a send is recorded, then the snapshot has the id and the SHA-256 of the exact file.
  Artifact: `snapshot.test:141-163`, `src/lib/apply/__tests__/submit-policy.test.ts:257`, `src/lib/apply/__tests__/apply-loop.test.ts:292`. Limit: `apply-loop.test.ts:210` does not prove its own title, see G-5.
- **[supported]** AC-5: Given a second call with an ask, when the first had none, then only the ask is filled; with `correct: true` a wrong resume is replaced and the correction is listed.
  Artifact: `snapshot.test:179-218`, `tool.test:82-88`.
- **[supported]** AC-6: Given a resume file that cannot be read, when a send is recorded, then it succeeds with a null hash and a warning.
  Artifact: `snapshot.test:165-175` (deleted and damaged file), `tool.test:112-115` (unreadable config).
- **[supported]** AC-7: Given an existing database without the column, when it is opened, then the column is added and old rows stay null.
  Artifact: `snapshot.test:280-295`, `src/lib/store/db.ts:275`.
- **[supported]** AC-8: Given the finished change, when `npm test` and `npm run typecheck` and `npm run eval:apply` run, then all pass.
  Artifact: the three command results below.
- **[absent]** AC-9 (LIVE, first day): the number of applications really sent equals the number of new rows with a snapshot.
  Artifact: none. The change is not deployed. G-4 can make this check fail on a real install.
- **[absent]** AC-10 (LIVE): new live applications carry snapshots, and at least 90% are complete after seven days.
  Artifact: none. The change is not deployed.

### DO items

- **[supported]** DO-1: `application-snapshot.ts` has the type and the three functions.
  Artifact: `src/lib/store/application-snapshot.ts:24-36`, `:64`, `:114`, `:43`. The type has the fields of the story.
- **[supported]** DO-2: `payBasis()` reads base, total, both and neither as the story says.
  Artifact: `src/lib/store/application-snapshot.ts:43-49`, `snapshot.test:126-138`.
- **[supported]** DO-3: nullable column `applications.snapshot_json TEXT` through `ensureColumn()`.
  Artifact: `src/lib/store/db.ts:275`.
- **[supported]** DO-4: `recordApplication()` takes an optional `snapshot` and writes it in its own transaction.
  Artifact: `src/lib/store/applications.ts:315`, `:325`, `:385`, `:410-441`.
- **[supported]** DO-5: files are hashed before that transaction starts.
  Artifact: `src/mcp/tools/applications.ts:195-197`, `src/lib/apply/submit-runner.ts:132`, `src/lib/apply/apply-loop.ts:428`. By reading; no test checks the order.
- **[supported]** DO-6: capture in exactly three callers.
  Artifact: `src/mcp/tools/applications.ts:201`, `src/lib/apply/submit-runner.ts:151`, `src/lib/apply/apply-loop.ts:508`. No other `recordApplication()` caller passes a snapshot. A live tool call on a row that another path made first captures nothing, see G-4.
- **[supported]** DO-7: a tool send is live when `submittedAt` is absent or `liveSend: true` is given.
  Artifact: `src/mcp/tools/applications.ts:193`, `tool.test:90-98`.
- **[supported]** DO-8: the tool takes `payAsked` and `postingText`; the text is used when the gig holds none.
  Artifact: `src/mcp/tools/applications.ts:52-55`, `:184`, `src/lib/store/application-snapshot.ts:115`, `snapshot.test:110-117`.
- **[supported]** DO-9: the tool returns `missing` and a sentence that names the gaps.
  Artifact: `src/mcp/tools/applications.ts:64-75`, `tool.test:54-59`. For a live call on a row without a snapshot, `missing` is empty and only the sentence tells the caller, see G-4.
- **[supported]** DO-10: a repeated live call fills only from its own arguments, never from the gig.
  Artifact: `src/lib/store/application-snapshot.ts:145-167`, `snapshot.test:179-195`.
- **[supported]** DO-11: `correct: true` replaces a wrong resume or ask and lists it; posting, posted range and level never change.
  Artifact: `src/lib/store/application-snapshot.ts:151-165`, `snapshot.test:197-229`.
- **[supported]** DO-12: a tailored resume uses `pdf_sha256`, a stored one the bytes from `loadResume()`, a missing file a null hash and a warning.
  Artifact: `src/lib/store/application-snapshot.ts:69-84`, `snapshot.test:140-176`.

### DO NOT items

- **[supported]** DN-1: no capture for imports, tracker sync, inbox follow-ups, drafts marked as sent, `markApplicationSent()` or `recordUndatedApplication()`.
  Artifact: `snapshot.test:247-277`.
- **[supported]** DN-2: old rows are not filled, and nothing is filled later from today's posting.
  Artifact: `snapshot.test:239-244` and `:179-186`, `src/lib/store/applications.ts:463`.
- **[supported]** DN-3: a record is not refused because something is missing.
  Artifact: `tool.test:54-59` and `:112-115`. Values that are present but invalid do cause a refusal, see G-2.
- **[supported]** DN-4: posting text and asks are not logged.
  Artifact: `src/lib/apply/submit-runner.ts:138` and `src/lib/apply/apply-loop.ts:501` write only the resume warning, which names the resume id and no path. `tool.test:72-80` checks the reply and `snapshot.test:119-123` checks the lists. No test captures log output; this is by reading.
- **[failed]** DN-5: files that plt-01 to plt-07 change are not edited.
  Artifact: the diff edits `src/lib/apply/__tests__/submit-policy.test.ts`, which plt-07 lists, and adds `src/app/navigation-wake.tsx`, its test and an edit of `src/app/layout.tsx`, which are also in the plt-01 diff. The two copies of `navigation-wake.tsx` are identical and merged without a conflict. The three files the story names (`docs/ARCHITECTURE.md`, `docs/mcp-setup.md`, the apply skill) are untouched.

### Fallback Claims

The four gaps the author reported, each written as the property a reader would expect, and one more found here.

- **[failed]** G-1: a merge of two gigs keeps the snapshot of a live send.
  Artifact: `src/lib/store/gig-merges.ts:14` and `:52-58`. When both gigs have an application, the row of the duplicate is deleted. If only that row had a snapshot, the active application has none. The data stays in the `gig_merges` undo record, so it is recoverable. No merge test mentions snapshots. Against the spec: no line covers merges, but it goes against the objective. The gap is real.
- **[failed]** G-2: `record_application` is never refused.
  Artifact: `src/mcp/tools/applications.ts:184` rejects the whole call when `postingText` is over 100,000 characters, and `:53` when the amount is zero or the unit is not hour, month or year. `tool.test:108-110` pins the second. Against the spec: the DO NOT covers only missing values, so its letter holds. Section 5 of the design discussion says the tool is never refused. The caller gets an error and can call again without the field.
- **[failed]** G-3: the row and its snapshot always name the same resume.
  Artifact: `src/lib/store/applications.ts:363` and `:413`. A row with channel `unknown` that is recorded again with another resume and without `correct` takes the new `resume_used`, while the snapshot keeps the old resume. Against the spec: the snapshot does what the story says; the row update is older behavior. Minor. `snapshot.test:231-237` covers this path without a resume, so it does not show the difference.
- **[failed]** G-4: a live `record_application` call always leaves a snapshot.
  Artifact: `src/lib/store/inbox-followups.ts:282-288` makes the row when the confirmation mail is read first; then `src/lib/store/applications.ts:463` keeps null and `src/mcp/tools/applications.ts:67` answers `missing: []`. A tracker row or a gig set to applied first has the same effect. `tool.test:100-106` pins it for a dated record. Against the spec: "do not fill old rows" supports the author, "capture when the send is live" does not. The story does not settle it. plt-07 fails a day that has a send without a snapshot, and such a row can never be repaired.
- **[failed]** G-5: in the apply loop, the stored hash is of the file that was uploaded, also when the file is replaced during the run.
  Artifact: `src/lib/apply/apply-loop.ts:428` hashes before the browser opens, and `src/lib/apply/engine/playwright-actuator.ts:135` reads the file when it fills the form. `apply-loop.test.ts:210-227` replaces the file between the two, in `openActuator`, and calls the old bytes "sent". Its fixture actuator reads no file, so the test does not prove the claim; a real browser would upload the newer file. The hash is right when the file is replaced after the upload.

### Command/Test Results

- **[supported]** `npm test`
  Artifact: `test.log`: 405 files passed, 1 skipped; 4976 tests passed, 3 skipped; `exit 0`.
- **[supported]** `npm run typecheck`
  Artifact: `typecheck.log`: `exit 0`.
- **[supported]** `npm run eval:apply`
  Artifact: `eval.log`: `exit 0`.

The six test files closest to the change were also run alone on the merged commit: 170 of 170 tests passed.

## Summary

27 supported, 6 failed, 2 absent: evidence only, no verdict.
