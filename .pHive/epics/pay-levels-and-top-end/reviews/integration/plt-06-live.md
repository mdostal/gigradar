# LIVE, plt-06 (merged as a4014486), counts only

Rehearsed on a private copy of the live store, deleted after, 2026-12-28 20:30 CT.
- `outreachApproval`, `sosia` and `apply.queueFill` are absent in the live config.
- Dry run and real fill on the copy gave the same counts: 20 added (3 fulltime-top, 10 contract-open-lead, 7 contract-good), 1.1 s.
  Left out: 958 limit, 383 no-position, 357 check-failed, 63 red-title, 1 already-applied, 1 already-queued.
- The order follows the levels, top first.
- Not ready to switch on. A look at the 20: a few do not belong. One is a legal role whose title no red word catches, one is a
  note about a board and not a job, and three sit in a contract level by pay although the work is marketing, growth or a shop system.
  Before switching on: settle those, and restart every client that runs an older build.

Deployed 2026-12-28 21:08 CT, dev a4014486, live copy 08e104ff, `queueFill` still absent.
- No table lost a row, integrity ok, 5,766 tests passed on the live mix.
- `fill_apply_queue` as a dry run on the live store: 20 added, the same counts as the rehearsal; added plus left out is 1,783, every open gig.
  It wrote nothing: 142 waiting rows before and after, no row in `queue_fill_runs`.
- Open: switch on after the points above, then the first real fill and the seven-day metric. Five open MCP servers still run older builds.
