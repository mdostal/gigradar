# LIVE results, plt-04 and plt-18 (deployed 2026-12-28 15:37 CT, dev 322227a4, live copy c0491897), counts only

One deploy, no table lost a row, integrity check ok. It was rehearsed before on a private copy of the store.
Data step before it: 86 gigs matched outside a scan still held a score from the version 1 rules run, which the
repair of w3-live.md had missed. The scores were cleared after a backup. 0 are left.

## plt-04: met
Compared row by row with the backup taken at the deploy.
- 975 open gigs without a description: 0 lost a matched group, 0 went down a tier, 0 lost a level. 97 gained a group, 37 a level.
- Rules run version 2: 7 heuristic pay flags cleared, 1 left. 393 gigs kept a match for want of text.
- 6 gigs with a description lost their match. On all six a false pay flag was cleared, so their posted pay counts again and is
  below the configured pay. 3 of them have no level now. This is intended.
- Check pay in the batch: no such gig was in the live queue, so this ran on a private copy of the live store with the live code.
  The gig came first of the four rows of its level, below the higher level. The submit check, dry run on, gave no
  refusal for pay, and said "pay unknown" where every other check passed.

## plt-18: open
The rules run lowered nothing. The first full scan on this build is the scheduled one at 17:00 CT.
