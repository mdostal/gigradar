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

## Sharing a log

Set `GIGRADAR_INCIDENT_FILE` to an absolute path outside the checkout in
a private directory shared only with trusted tools. Run
`npm run incidents -- import` to upsert records, then
`npm run incidents -- export` to replace the file with a snapshot (0600).
Coordinate writers and back up the original before exporting. Export includes
private evidence, so never publish the file.

Each line is a JSON object. Use nonempty strings for `id`, `channel`, `type`,
`verdict` and an ISO timestamp with timezone for `occurredAt`.
Optional strings are `claimedOrg`, `claimedPerson`, `gigKey` and `lure`.
Use arrays of strings for `asks`, `redFlags`, `exposed` and `actions`.
Record exposure categories such as `phone` and `resume`, never their values.
Only use integer `personId` and `companyId` from the same local database.
Use unique external IDs outside the reserved `person:`, `company:` and
`gig:` prefixes. Reimporting an exported ID can enrich its type and context.
Local scam marks take precedence over imported verdicts. Only trusted tools
should write the file because a literal `scam` verdict affects prevention.
