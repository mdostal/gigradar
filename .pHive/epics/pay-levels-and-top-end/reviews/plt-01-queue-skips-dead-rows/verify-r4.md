skill_invoked: skills/verify/SKILL.md

# Verify, round 4: plt-01-queue-skips-dead-rows

Pull request 703, head `513c572b`, base `5f9d63b6`. Scope: the full diff `e775d85e..513c572b`, which changes only `src/lib/sources/ladders-parse.ts` and its test. Claims marked "carried" are from `verify-r3.md`; their files are unchanged since that head. "Run" means the parser of `dev`, `e775d85e` and this head was run on the text.

## Verify Evidence

### Acceptance Criteria

- **[supported]** AC-1, closed gigs are skipped with a reason. Artifact: carried.
- **[supported]** AC-2, a row that needs a check is handed out. Artifact: carried.
- **[supported]** AC-3, `$150,000 - $180,000k/yr` is 150,000 to 180,000 a year, and `$150K - $200K` is 150,000 to 200,000.
  Artifact: `src/lib/sources/__tests__/ladders.test.ts:74,77`; run.
- **[supported]** AC-4, `$150K - 180,000` is 150,000 to 180,000.
  Artifact: `src/lib/sources/__tests__/ladders.test.ts:78`; run.
- **[supported]** AC-5, `$150K - 1,000 employees`, `$150K - 5,000+ employees` and `$95/hr - 94105` have no maximum; `$5K - 7,500 per month` gives 7,500 a month.
  Artifact: `src/lib/sources/__tests__/ladders.test.ts:94,95,120,133`; run.
- **[supported]** AC-6, reserving an archived gig is refused. Artifact: carried.
- **[supported]** AC-7, `pay_top` is the yearly figure. Artifact: carried.
- **[supported]** AC-8, the three commands pass. Artifact: Command/Test Results.
- **[absent]** AC-9 (LIVE). Artifact: none; it cannot be met before a deploy.

### REWORK items

- **[supported]** RW-1 to RW-4 and RW2-1. Artifact: carried; RW-1 and RW2-1 run again.
- **[supported]** RW2-2, a lower second figure, or 10,000 or more after an hourly rate, is dropped.
  Artifact: `src/lib/sources/ladders-parse.ts:103-104`. The limit of three times the first figure replaces the fixed limit. A first figure of 3,334 an hour or more could pass it, which is not a real rate.
- **[supported]** RW2-3, the failed claim of round 3: every text named there now has no maximum.
  Artifact: `src/lib/sources/__tests__/ladders.test.ts:98-123`; run. Also 6,048 generated texts (7 first figures, 12 second figures, 24 things that are not pay, 3 separators): false maximums were 0 on `dev`, 1,785 on `e775d85e` and 0 on this head. The remaining limit is R4-1 in `review-r4.yaml`.
- **[supported]** RW3-1, one rule with the four stated conditions; otherwise the figure is dropped with its unit.
  Artifact: `src/lib/sources/ladders-parse.ts:101-109`.
- **[supported]** RW3-2, the R3-1 texts are tests, and the changed developer tests are listed in the pull request.
  Artifact: `src/lib/sources/__tests__/ladders.test.ts:92-128`; pull request text, "For the reviewer". The three changed cases are the ones that round 3 predicted.
- **[supported]** RW3-3, the exceptions for people, postal codes and years are gone.
  Artifact: the diff removes `PEOPLE_RE`, the hourly limit and the round-thousand test.

### DO NOT items

- **[supported]** DN-1 to DN-3. Artifact: carried; three times the first figure is a relative limit, not a yearly upper limit.

### Fallback Claims

- **[supported]** `$150K - 180K` keeps only its minimum, as on `dev`.
  Artifact: `src/lib/sources/ladders-parse.ts:63`; run on all three.
- **[supported]** Without that rule `$150K - 401k, dental` would be read as a range.
  Artifact: 401,000 is 2.7 times 150,000, has a suffix, and a comma follows.
- **[supported]** `$95/hr - $190,000/yr` is the same as on `dev`. Artifact: carried; figures with two dollar signs take the same path.

### Stored listings (read-only, counts only)

- **[supported]** Listings with a dollar figure: 1,212 of 4,772. On all their dollar texts, `dev` and this head differ in 13 texts in 10 listings. All 13 are true ranges that now have their maximum. No false maximum was found.
- **[supported]** Compared with `e775d85e`, two true maximums are lost ("(inclusive of", "based on experience") and one is gained. `dev` misses the same two.
- **[supported]** Ranges with K on both figures: 7 listings with one dollar sign, 130 with two.

### Command/Test Results

- **[supported]** `npm test`: 406 files passed, 1 skipped; 5,031 tests passed, 3 skipped. Artifact: own run on `513c572b`, at most 3 workers, exit 0.
- **[supported]** `npm run typecheck`: no errors. Artifact: own run, exit 0.
- **[supported]** `npm run eval:apply`: no failed case. Artifact: own run, exit 0.
- **[supported]** GitHub CI on `513c572b`: success, and the pull request can be merged. Artifact: check `ci`.

## Summary

All claims supported except one absent (AC-9, LIVE); 0 failed. Evidence only, no verdict.
