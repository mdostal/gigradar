# W3 live check: plt-03 (2026-12-28, dev 1207f71d, live copy efa271b1)

Deployed 04:57 CT. No row lost. The rules ran once, version 1, no manual level touched.

Levels, row by row against the backup: 22 gigs gained a level, 53 got a better one, none lost one or got a lower one.
Without a level: 367 before, 345 after. `unknown-type` + `not-comparable`: 14 before, 4 after.

**Fault found.** 339 open gigs lost their matched group and 301 went from green to yellow. None of those has a
stored description. Their match came from an importer or agent that had read the posting, and the re-check judged them
by title only. The criterion "no gig that passed the gate before is now rejected" was therefore not met. Neither the
reviews nor the random comparison saw it, because both compared code with code, not code with a match made elsewhere.

Repair, 05:20 CT: match, tier, band and profile fields of 394 gigs were put back from the deploy backup, after a new
backup. After it: 0 lost, 0 worse tier, 0 lost level, integrity check ok. The rules run does not repeat for version 1.

The code fix is the first task of plt-04, which raises the version. plt-04 must not go live without it.
Lesson for each later data re-check: compare the live store row by row with the backup before calling LIVE met.
