# LIVE results, wave 0, deployed 2026-12-27 22:00 CT (dev 2db24a1a), counts only

- plt-01: met. `list_apply_batch` offered 1 job, status `new`. 141 rows skipped: 71 applied, 64 archived, 6 ignored.
- plt-15: met for every source that scanned well. Baseline 251 stuck gigs. After one full scan 207 reopened, 41 were
  rightly closed because the source no longer lists them, and 3 wait for a page reading (`linkedin`, whose scan
  failed with HTTP 429). No gig with an application became `new`. Of the 207 reopened: 1 green, 168 yellow, 38 red.
  Rows without an outcome source stay closed (t-029).
- plt-08: open. The runs call `record_application` at the moment of sending from 2026-12-28 on. Check after the first
  day, and the 90% share after seven days.
- Seen on the way: `fractionus` listed 54 fewer jobs than five hours earlier (t-033).
