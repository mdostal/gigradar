# W1 live check: plt-02 (2026-12-28, build 2548d370)

Deployed 01:04 CT. 127 tables kept every row. Dashboard, scheduler and MCP server (227 tools) answer.

`get_level_readiness` on the live store: 8 checks, 5 ready, 3 not ready.
- Not ready: `daily-target`, `eligible-levels`, `dry-run-off`. Each names its setting and the fix.
- 1661 open gigs counted: 1294 in a level, 367 without (208 title-only, 133 below floors, 14 not comparable, 12 unknown).
- 1 open gig in a level is queued. Filling the queue is plt-06.

Known limit, seen live: `current-build` passes while two MCP servers from older copies still run. Its text says that
such a client may not be seen. plt-17 closes this (#707).

Result: LIVE met. The three settings are changed in plt-07, with the owner's word for the dry run.
