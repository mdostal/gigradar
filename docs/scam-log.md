# Private scam log (PANT-3216, #630)

The Today dashboard should count each incident once by type, channel and
Monday UTC week, including separate phone and resume exposure totals.
Use explicit people and company facts and withdrawal events as live records
so historical marks appear and repeated marks do not inflate counts.
Test both prevention and people views against the same records.

Keep private JSONL exchange separate from the anonymous market report.
Validate the entire file before importing, key updates by incident ID,
and test repeated imports and export into a fresh store. Only an explicit
scam verdict should block an application. Heuristic scores remain advisory.
