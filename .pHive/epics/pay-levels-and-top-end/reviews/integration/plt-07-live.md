# LIVE, plt-07 (PR 726), counts only

Rehearsed on a private copy of the live store, deleted after. Deployed 2026-12-29 01:34 CT, live copy 0b393bdd: the earlier live copy,
dev 0541cf50 with plt-07 (55cf145a), and the scam-hold fix (PR 748, 46513314). Not in it: PRs 733, 739, 741 (no review on file).
- 135 tables kept every row, 3 new tables, 5,958 tests passed on the live mix (second try; the first had timeouts under load).
- `list_apply_batch` answers with `core` (configSchema 1, not stale), the same single gig as before, 141 skipped rows counted by reason.
- No gig is held as "started without an outcome", no queue row has `needs_check`.
- `missingInfo`, `outreachApproval`, `sosia`, `hiringPosts`, `boardCare`, `apply.queueFill` and `apply.pacing` are absent.

Open, before the story is complete:
- One scheduled slot that works from core. Needs `queueFill` on (t-049) and `dailyTarget` set, and the scheduled run on the new skill.
- Compare the reservations with the batch order by hand (F5) and read `cutover` the same day.
- Then the notice on #526, and close #525 and #688.
