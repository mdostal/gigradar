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

## plt-18: met
Compared row by row, the store right after the deploy against the store after the full scan of 17:00 CT on 2026-12-28
(finished 17:14, 1,334 found, 306 passed).
- 883 open gigs were seen again. 222 of them had no text before the scan: 0 lost a matched group, a tier or a level.
- All open gigs: 0 lost a level, their pay, their text or their score. 1 has another level.
- 3 gigs with text lost a group. On two the AI check read the posting and took it out of one group, with a reason.
  On the third the model's pay flag was gone and its band and score changed with it. None of the three is this bug.
- Four sources failed in the scan: three mailboxes and one board. The mailboxes and the board had failed before the deploy too.
- No table lost a row, integrity check ok.
