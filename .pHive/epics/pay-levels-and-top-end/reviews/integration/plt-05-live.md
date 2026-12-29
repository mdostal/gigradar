# LIVE result, plt-05 (deployed 2026-12-28 19:12 CT, dev 1bb5b8da, live copy 970ae1df), counts only

Met.
- `get_level_readiness`: 6 open gigs sit in the "pay not posted" position, 0 of them queued. plt-06 fills the queue.
- Revived rows: 0. No waiting row on this store was ever evicted, so none could come back.
- No table lost a row, no open gig lost a group, tier or level, integrity check ok. 5,574 tests passed on the live mix.
- Seen on the way: 141 of the 142 waiting rows belong to gigs that are applied, ignored or archived. The cleanup that parks
  them runs only with `apply.pacing` or `apply.ranking` set, which this install does not have. The batch skips them.
