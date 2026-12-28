# Verify evidence, plt-18 round 2

skill_invoked: skills/verify/SKILL.md
Pull request 713, head 5e769e4c34c84937f5bfebcef2d4988156d3b95e, on dev 9b700f6b (dev has nothing newer). Every claim was checked again; nothing is taken from round 1.
Tests named T:n are in `src/lib/apply/__tests__/scan-without-text.test.ts`; "runner" is `src/lib/apply/runner.ts`, "gigs" is `src/lib/store/gigs.ts`.
"Fault": the line was broken on purpose in a scratch worktree and the named test failed. Eight faults were made and each was caught.
"Probe": throwaway tests in a scratch worktree with invented gigs, on this head and on dev. The largest: 1,500 gigs (473 imported matches without text or score, 501 with stored text), 5 kinds of pay including none, a percentile group, the rules run, then scans.
The live store and config were not opened.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: a green gig with a stored description keeps match, tier, score and level; `assessment` is `full`.
  Artifact: runner:361,376; T:62 compares the whole stored row for no text, empty and blank text; T:76. Fault caught by 6 tests. Probe: 0 of 501 gigs differ between a scan without and with the text (dev: 501).
  Limit: the rest of the card is the same. A card without pay can lose the level (F1).
- **[supported]** AC-2: a check-pay flag from the stored text stays and no ask uses the figure.
  Artifact: runner:376 runs before the pay check; T:84. Fault caught.
- **[supported]** AC-3: an imported match without text stays, a new group is added, no score is stored.
  Artifact: runner:378,425,512; gigs:867,882,900; T:95 (three scans), T:112 (empty score map, with a rules run that adds a group), T:127 (AI). Faults caught in each part.
  Probe: 0 of 473 lost a group, a tier or a level, none got a score, and a second scan changed nothing (dev: 200, 473, 389 and 473).
  Limit: every repository test has pay on the card. Without it group and tier stay and the level goes (F1).
- **[supported]** AC-4: a gig without text that a scan matched loses the match when the criteria become stricter.
  Artifact: gigs:867; T:142. Fault caught.
  Limit: this holds for a match that a scan made alone. A group that a scan added to an imported match stays (review G2).
- **[supported]** AC-5: new text decides. Artifact: runner:375; T:149, over a scan's match and an import.
- **[supported]** AC-6: 500 listings, one query. Artifact: runner:361, gigs:837; T:163.
  Limit: the test counts reads that select the description. The pay flag was already read per gig. Probe: 200,000 keys in one call took 0.2 s.
- **[supported]** AC-7: the three commands pass, see below.
- **[absent]** AC-8 LIVE: needs a deploy.

### Rework since round 1
- **[supported]** F2: an empty score map counts as no score, in the scan and in the rules run. Artifact: gigs:860,868,900; T:112. Two separate faults (in `hasScore()` and in `addScores`) are each caught.

### DO items
- **[supported]** Stored text is on the listing before the pay check, gate, AI check, level and draft. Artifact: runner:376; T:62 checks the gig that the draft gets.
- **[supported]** No text and no score: keep and only add, with the plt-04 helper. Artifact: runner:425.
- **[supported]** Levels use the kept groups. Artifact: runner:512, then :518; T:95.
- **[supported]** No text and a stored score: judged again. Artifact: runner:378; T:142.
- **[supported]** Other paths checked and listed in the pull request. Artifact: only `upsertOne()` and `rematchGroups()` write a match on a stored gig, apart from the tier and band writers of plt-04. `recordScan()` is called only in the runner. `ensureGig()` returns before it writes (gigs:740).
- **[supported]** Docs. Artifact: `docs/ARCHITECTURE.md:201`.

### DO NOT items
- **[supported]** A closed listing is not judged or changed. Artifact: runner:374; T:155.
- **[supported]** No setting or column added. Artifact: the diff has five files, none of them schema or config.
- **[supported]** No read of the text per gig. Artifact: runner:361.

### Fallback Claims
- **[supported]** Gigs merged under another key: a merge deletes the duplicate's row, and a listing of that key does not update the kept row (gigs:290-303). Reading by the raw key is therefore right. Probe: the kept match is unchanged.
- **[supported]** Manual pay and level stay, also with a card without pay. Artifact: gigs:264, `keepPriority`; probe (pay).

### Command/Test Results
- **[supported]** `npm test`, own run on this head: 417 files passed, 1 skipped; 5,423 tests passed, 3 skipped. No timeout.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[supported]** CI on this head: passed.

## Summary
23 supported, 0 failed, 1 absent (LIVE). Evidence only, no verdict.
