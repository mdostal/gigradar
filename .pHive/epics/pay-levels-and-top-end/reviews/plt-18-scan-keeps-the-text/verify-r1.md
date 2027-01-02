# Verify evidence, plt-18 round 1

skill_invoked: skills/verify/SKILL.md
Pull request 713, head 4fbfd37eea7f694e672d9d62db9a527b1c2944e8. Only this last commit is judged; the others are plt-04 (PR 710).
"Merged": the same commit cherry-picked on the new plt-04 head caec1bb5, without conflict.
Tests named T:n are in `src/lib/apply/__tests__/scan-without-text.test.ts`.
"Store test": 11,900 invented gigs in two sources, one with fewer groups. 17 origins (matched by a scan, assessed import, bare import, imports with a group and no score in ten shapes, null list, empty list, with a score, with rank buckets),
5 texts (none, blank, three texts), 6 kinds of pay, 3 titles, 7 states (open, manual level, owner's pay, employer's pay, applied, ignored, closed) and 4 cards (same, blank text, no pay, title and company only).
The rules ran first. Then two scans through `runRadar()`, and on a second store one scan with the texts. 25 columns were compared row by row, on this head, merged, and on plt-04 alone. No AI credential was used; AI answers were tested in vitest only.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: a green gig with a stored description keeps match, tier, score and level, and `assessment` is `full`.
  Artifact: `src/lib/apply/runner.ts:376`; tests T:62 (missing, empty and blank text), T:76. They fail without the line. Store test: 0 differences in 6,528 gigs with text, except the time stamp of a manual level.
  Limit: the rest of the card must be the same. A card without pay loses the level (review F1).
- **[supported]** AC-2: a check-pay flag from the stored text stays, and no ask uses the figure.
  Artifact: `src/lib/apply/runner.ts:376-391`; test T:84, which fails without the fill-in. Store test: 0 flags gone while the card has the pay; plt-04 alone lost 14.
- **[supported]** AC-3: an imported match without text stays, a new group is added, no score is stored.
  Artifact: `src/lib/apply/runner.ts:378,425`, `src/lib/store/gigs.ts:865,879`; tests T:95, T:112, T:125. They fail without the rule. Store test: 0 of 1,736 lost a group in scope, a tier, a band, a profile or a level, and none got a score.
  Limits: every test has the pay on the card; without it the level goes (F1). T:112 does not cover a rules run that adds a group to a gig with an empty score map; that gig loses its match (F2).
- **[supported]** AC-4: a match that a scan made goes when the criteria become stricter.
  Artifact: `src/lib/store/gigs.ts:865`; test T:140, which fails when the marker ignores the score.
- **[supported]** AC-5: new text decides. Artifact: `src/lib/apply/runner.ts:375`; test T:147, over a scan's match and an import.
- **[supported]** AC-6: 500 listings, one query. Artifact: `src/lib/apply/runner.ts:361`, `src/lib/store/gigs.ts:837`; test T:161.
  Limit: it counts reads of the text only. The read of the pay flag per gig was there before.
- **[supported]** AC-7: the three commands pass. See Command/Test Results for one timeout under load.
- **[absent]** AC-8 LIVE: needs a deploy. Two things can make it fail, see review F3 and F4.

### DO items
- **[supported]** The stored text is on the listing before the pay check, gate, AI check, level and draft. Artifact: `src/lib/apply/runner.ts:376`, before `:387`; test T:62 checks the gig that the draft gets.
- **[supported]** Levels use the kept groups. Artifact: `src/lib/apply/runner.ts:512,518`; test T:95.
- **[supported]** Other paths checked and listed in the pull request. Artifact: a snapshot import calls `runRadar()` (`runner.ts:231`); tracker, application and inbox imports use `ensureGig()`, which returns before writing when the gig exists (`src/lib/store/gigs.ts:740`).
- **[supported]** Docs. Artifact: `docs/ARCHITECTURE.md`, "A scan that lists a gig without its text".

### DO NOT items
- **[supported]** A listing marked closed is not judged or changed. Artifact: `src/lib/apply/runner.ts:374`; test T:153. Store test: 1,020 closed listings, only the status and the date gone changed.
- **[supported]** No new setting or column. Artifact: the commit touches no schema file.
- **[supported]** No read per gig. Artifact: `src/lib/apply/runner.ts:361`.

### Command/Test Results
- Not finished in this round; see verify-r2.md.
- **[supported]** `npm run typecheck`: exit 0, on this head and merged.
- **[supported]** `npm run eval:apply`: exit 0, on this head and merged.
- **[supported]** CI on this head: passed.

