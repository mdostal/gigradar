# Application snapshot (#689)

A gig keeps changing after you apply: a later scan can rewrite its posting,
its pay and its level. So an application that gigradar sends, or that an
agent records right after sending, keeps a copy of what was true at that
moment. It is one JSON value in `applications.snapshot_json`. The code is
`src/lib/store/application-snapshot.ts`.

## Fields

| Field | What it holds |
| --- | --- |
| `v` | The version of this shape, `1` |
| `capturedAt` | When the snapshot was made |
| `resume` | The resume's id and the SHA-256 of the exact file, or `null` when nobody said which resume went |
| `posting` | The posting's text and its SHA-256, or `null` when there is none. A text over 100,000 characters is cut to that length and has `cut: true`; the hash is of the part kept |
| `postedRange` | The posted pay: `min`, `max`, `unit`, `basis` and `state` |
| `level` | The gig's pay level and whether a rule or a person set it. A `null` id means it was judged and has no level. A `null` level means it was never judged |
| `ask` | The pay asked for: `stated` with an amount and unit, `not-asked`, or `unknown` |
| `corrections` | Each resume or ask that was replaced later, with the time |

- `postedRange.state` is `posted`, `not-posted`, or `check-pay` for a figure
  that was flagged as unlikely and that nobody has verified.
- `postedRange.basis` is `base` when the text says "base salary" or "base
  pay", and `total` when it says "total compensation" or "OTE". With both or
  neither it is `unknown`.
- A stored resume is hashed from its decrypted file. A tailored resume
  (`tailored:<id>`) uses the hash stored with it. When the file cannot be read
  or the name is not a stored resume, the hash is `null` and a warning says
  so. The application is recorded all the same.
- When gigradar sends a stored resume itself, it reads the file once. The hash
  is of the bytes it uploads, also when the stored resume is replaced while the
  form is open.

## The readable copy of a resume

Stored resumes are encrypted on disk, so the apply loop uploads a readable
copy. The copies are in `resume-uploads/` in the data folder, which only your
account can open (folders 700, files 600). The code is
`src/lib/apply/resume-copies.ts`.

- A copy is deleted as soon as the run has closed its page, whatever the
  outcome.
- It stays only while a page is left open for you to finish, because the
  browser reads the file when the form is sent. That is a page of
  `apply:drain --headed`, until you close it or the browser, or a T3 tab.
- gigradar cannot see that a T3 tab was closed. The first run after one of
  these deletes its copy: the application no longer waits for you, another run
  uses the tab, or a day has passed.
- Every run first deletes copies that no open page needs, such as those of a
  run that crashed.
- When the resume cannot be read or the copy cannot be written, nothing is
  opened or sent. The application waits for you as `needs-human`, with the
  reason. The encrypted file is never uploaded.

## When it is captured

Only by a live send:

- `record_application`, when `submittedAt` is left out or `liveSend` is true;
- a submission through a submit adapter (`src/lib/apply/submit-runner.ts`);
- a submission by the apply loop (`src/lib/apply/apply-loop.ts`).

Everything else leaves the column `NULL`, which means "not captured": imports,
tracker rows, confirmation mail, a draft or queue item marked as sent, and
undated rows.

One of those can make the row before the live call arrives, for example when
the confirmation mail is read first. A live call then still captures a
snapshot if the application was sent within the last 24 hours. For an older
row it stores none, because today's posting does not prove what was sent then.

When two gigs are merged and both have an application, the active application
keeps its own snapshot, or takes the duplicate's when it has none. It then also
takes the resume of that send, so both name the same one. Undoing the merge
puts everything back.

The submit adapters and the apply loop do not know the pay asked, so they store
`unknown`. A live `record_application` call for the same gig can fill it.

## Filling and correcting it

`record_application` returns `missing`, which can name `resume`, `ask` and
`posting`, and `snapshotNote`, which says the same in a sentence. `missing` is
`["snapshot"]` when the application has no snapshot at all. An ask of
`"not-asked"` is complete. Nothing is refused because something is missing. An
ask or posting text that cannot be stored is left out, and `warnings` says so.

Call the tool again with the missing values to fill them. It uses only what
that call gives (`resumeUsed`, `payAsked`, `postingText`), never the gig as it
is today. A value already stored is kept. Another resume without `correct` changes
neither the application's `resume_used` nor the snapshot, and `warnings` says so.

With `correct: true` the call replaces a wrong resume or ask and adds an entry
to `corrections`. The application's own `resume_used` follows a corrected
resume. The same resume id keeps its stored hash, because its file may have been
replaced since. A stored posting, the posted range and the level never change.

## Privacy

The posting text and the pay asked stay in the local database. They are not
logged, not repeated in the tool's reply and not part of application lists.
