# Design discussion: pay levels and the top end

Input: `research-brief.md` and `grill-record.md` in this folder. Base: `dev`. All pay figures are invented.
Revision 2: the grill and the architect review are settled here. Section 6 has the list.

## 1. What Are We Doing?

The owner can already describe pay levels, in order, and GigRadar can already sort queued work by them. Yet the levels do not decide what gets found, ranked or applied to. We are closing that gap from one end to the other.

When this is done:

- A well-paid new gig reaches the front of the queue without anyone adding it by hand.
- Two levels can sit side by side and take turns, for example a full-time level and a part-time level.
- Higher pay always counts for more. It never holds or skips a job, and a typo in a posting cannot distort the rest of the list.
- Missing or partial pay is shown as unknown and does not push a job to the bottom.
- Searches ask for high pay where a board supports it, and a report shows which sources produce top-level gigs.
- Every live application keeps what was true when it was sent: resume, posting, posted range, level and pay asked.
- The market check says what can be known today, and says plainly what is not known yet.
- Scheduled runs take their work from core, a standing measure proves it, and the old long prompt is retired.

It must work for any single-user install, so every level, pairing, threshold and schedule is config.

Out of scope: the five-part score (#658), submit-check behavior (#657), skills-first resume layout and A/B assignment (#666), and a second pay-range model (#680).

## 2. What I Found

**The ordering works, but it is starved.** `buildRankKey()` (`src/lib/apply/queue-ranking.ts:10`) only orders rows in `apply_queue`, and nothing fills that queue from new gigs by level. Dead rows are the other half: `orderedCandidates()` (`src/lib/store/apply-queue.ts:294`) does not check gig status, so an old queue would be previewed as work.

**Many good gigs have no level because their type is unknown.** Several fractional boards never set a type. An invented gig at $100-$120 an hour with no type gets no level, and the report says "not comparable", which hides the cause.

**Better rules do not reach stored gigs.** The stored level is rewritten only when a scan sees the gig again or the `apply` config is saved (`src/mcp/tools/config.ts:181`). Without a re-evaluation, an upgrade changes nothing for today's list.

**The top end is flat, and unknown pay is last.** `scoreQueueCandidate()` (`pacing.ts:386`) stops rising at one pay anchor and scores missing pay as zero. It also adds 100 points when posted pay clears a private floor (`pacing.ts:417`), so inside a level a gig with unknown pay can never pass one with known pay. Changing the curve alone would not fix that.

**The score leaks the masked floor.** `list_apply_batch` returns the raw `rankKey` (`queue.ts:376`). The 100-point step tells a reader which side of a private floor a posting is on.

**The caps hide data errors.** `$150,000 - $180,000k/yr` parses to 180,000,000 (`ladders-parse.ts:78`). Yearly pay has no upper check. "Salaried, not an hourly role" is enough to flag a real salary, which then loses its level (`priority-level.ts:69`). The daily brief and company slots divide by the best pay in the set (`daily/brief.ts:90`, `company-slots.ts:106`), so one typo flattens everyone else. `pay_top` is yearly in most writers but the raw unit in the rescorer (`pacing.ts:498`).

**There are two ways to hand out a gig.** Agents reserve with `reserveApplySlots()` (`apply-reservations.ts:112`). The scheduler claims with `nextApplyItem()` (`queue.ts:591`). Turn-taking must work in both. The daily drain also picks its head with `peekNextApplyItem()` (`store/apply-queue.ts:277`), which ignores level ceilings.

**The code refuses to turn hourly pay into yearly pay, on purpose.** `normalizeRate()` (`gate.ts:428`) calls that too speculative. We keep that rule.

**The analytics exist; the stored facts do not.** An application has no pay ask, and analytics read the gig's current rate and level, which later scans rewrite. `maturePositiveRate` can pass 100% (`scoreboard.ts:430`).

**The missing config field was an old build.** An older checkout was serving MCP. A strict old schema also rejects the whole config once it meets a key it does not know.

**Words used here.** A *level* is an owner's pay rule. A *position* is a level's place in the order; two levels may share one. A *tier* is green, yellow or red role fit. A *band* is pay against a profile floor. A *posted range* is the pay written in the posting; the field is `postedRange`, never "band". A *rank bucket* is a shortlist group. A *run* is one scheduled piece of work by an agent. A *reservation* is a place that core hands out for one application. Older text here and in the stories says "slot" for both; new text does not.

## 3. My Proposed Approach

Ten slices, cut into 16 stories. One story is one small pull request. Four slices hold two stories each, because one pull request would mix unrelated risks. Every story ends merged, deployed to a live install, switched on, and checked there.

### Slice 1: the queue tells the truth

Dead rows leave the preview and the claim, with a reason, except rows that still need a check on an earlier attempt. The `k` parse is fixed. The rescorer writes `pay_top` as yearly effective pay. Then one read-only tool, `get_level_readiness`, names every setting that stops levels from taking effect. Later stories add their own checks to it.

A gig that a scan closed and a later scan sees again is open again. Without this, hiding closed rows would hide live jobs with a reason that looks correct.

### Slice 2: levels reach every gig

**Work type.** A new function returns the type and its basis. It tries the contract-to-hire flag, the stated type, a title word, a yearly unit, the source default, and an hourly unit last. `effectiveEngagementType()` stays as it is, because pay asks and floors depend on it (`apply/pay.ts:14,23`). In the gate, an inferred type adds profiles to today's set and never removes one, so a pass cannot become a reject.

**Honest causes.** "Unknown type", "hours not stated" and "different pay unit" replace the catch-all "not comparable".

**Stored gigs.** Core keeps a version number for its matching rules. When the stored number is older, core re-evaluates open gigs on its own and records counts per level before and after.

**Check pay.** Doubtful pay places a gig in a level provisionally, at the top of that level. It never blocks or holds a send. Automatic mode may submit it as "pay unknown". No pay ask is built from the figure. Opening the posting resolves it, and confirmed pay recomputes the level. The employer's own page beats a board's copy, and a later scan of the board does not put the old range back. The text check becomes narrow: it needs the gig's own figure next to another unit. Hourly and monthly limits rise so real top contract rates are not flagged, and yearly pay gets an upper limit.

**Pay basis.** A posting may state total pay, base pay or neither. This is read from the text when needed, and stored in the application snapshot. Base-only pay is compared as posted, and the reason says so.

### Slice 3: the queue fills itself by level

**Good gigs keep their place first.** A level can already say how unposted pay is treated (`unbanded`). When nothing matches, a good-fit gig whose pay is not posted, or cannot be compared, goes to a visible "pay not posted" position just before the lowest level. A red title word evicts a leveled gig only when no owner core title or keyword also matches; otherwise the gig stays, marked. Real hard limits still reject. An evicted row comes back when its gig gains a level.

**Then the filler.** After each scan, core adds open gigs in the chosen levels, in level order, through the existing `enqueueGigForApply()`. It skips anything already applied to. It does not need research on file; the run does that before applying. Each fill reports what it added and left out, with reasons, and names high-paying gigs left out. A dry run is the default for the manual tool. This story also makes the config accept `turnGroup`, still unused.

### Slice 4: the first real run takes work from core

One scheduled slot uses the batch and nothing else for its order. The batch says which build and config version is serving, and the skill stops if that is missing or too old. Under `dryRun` the reply says it is a dry run and what would have happened, so an agent no longer reads it as a refusal without a cause. The batch stops returning the raw rank key.

`dryRun` stops real sends, so a readiness check blocks the move while it is on. The owner decides that setting.

The run counts as passed only with a minimum number of live leveled rows, at least one application, and a minimum number of gigs taken from core and either applied to or closed with a written reason. An empty day is a fail. A day with a send that has no snapshot is a fail too.

### Slice 5: the application snapshot

One nullable JSON column on `applications` holds resume id and file hash, posting text, `postedRange`, level and ask. It is captured only when the caller marks a live send. Files are hashed before the transaction. Imports and undated rows stay unknown and are never filled from today's posting. `record_application` names each missing item. The target is 90% complete on new rows. On the first live day, real sends are compared with snapshots, because an install that imports its sends later would never get one. This slice touches no file used by slices 1 to 4, so it can start on day one.

### Slice 6: two levels side by side

Levels that share a `turnGroup` share a position and take turns. The last level handed out is stored in `apply_turns(turn_group, last_level_id)` inside the existing write transaction. The turn moves once per gig handed out, on both paths, and never for a row that needs a check. It never moves inside `claimNextApplyItem()`, because a claim can still turn out to be a duplicate. The preview picks its head again after each simulated take. The daily drain respects level ceilings. The filler uses the same turn order, so one level cannot use up the whole limit.

Preview equals claims is promised for one snapshot and one platform scope. A new scan or another lane can change the answer, and the document says so.

### Slice 7: a pay score that never stops rising

Inside a level, pay scores `r / (r + 1)`, where `r` is pay divided by the level's floor, in the level's own unit. It always rises and never reaches 1. Unknown pay scores as `r = 1.5`. That is a deliberate choice: it ranks above a gig that only just clears the floor and below one that pays well. The 100-point floor step is dropped for installs with levels, because the rank key already compares floors before levels. The brief and company slots compare against the middle of the set, not its top. Only now does flagged pay stop counting as real pay in the score (`pacing.ts:385`).

### Slice 8: high-pay searches

First, Himalayas keeps the pay it drops today, one table says what each source supports, and a report shows posted pay and top-position gigs per source. Then signed-in high-pay searches appear as work items in the ordered run plan, with a URL and when it was last opened. Overdue ones show in the daily report. A visit counts only with proof that the page was read while signed in; a sign-in page is stored as `needs-login`. A find is imported, given a level and reserved before it is applied to. The normal search always keeps running, because a pay filter hides unposted pay.

### Slice 9: market check, first version

It answers without replies first: how asks compare with posted ranges, the share of postings with no pay, and open gigs per level and source. It then says "too high or too low: not known yet, needs N more replies". Groups are compared with Wilson intervals, mature applications above and below the line, and at least 10 of the compared outcome in each group.

### Slice 10: every slot on core

All scheduled slots move over. A standing measure shows the share of the last N applications taken in level order, by level. The daily report warns when a run goes around core or a level gets no work. The old prompt also holds rules about sign-in, proof and honest answers. Each gets a home in core or the skill, with a test, before the prompt is retired.

Order does not prove that a run happened. Core's own scheduler therefore compares expected runs with stored rows and reports a late, dead or incomplete one. It works even when the tool that starts the runs is broken.

## 4. What Could Go Wrong

**High: everything ships and nothing changes.** This already happened once. Activation is part of each story, stored gigs are re-evaluated, readiness names inactive settings, and slice 4 puts one real run on core before the harder work begins.

**High: preview and claim disagree.** Five places read level position. One shared position function and a "preview equals claims" test are the guard.

**High: an added profile lets a bad gig pass.** In the gate, a rate that cannot be compared counts as "not published" and passes. If an hourly gig is now tried against a yearly profile, a low hourly rate could slip through. An added profile therefore counts only when it can compare the posted pay, or when no pay is posted at all.

**High: mixed builds on one store.** The schema accepts a new key first. Clients restart. Only then is the key written.

**Medium: a typo sits at the top of a level.** We accept this. Applying to a job with a typo costs little, opening the posting settles it, and no ask is built from it.

**Medium: queue filling floods the day.** There is a limit per run and a preview. Caps and the submit policy still decide every send.

**Medium: title words mislead.** "Interim" may be a full-time contract. Whole words in titles only, always with the reason.

**Medium: two scores grow apart.** #658 must reuse our pay function. We say so on that issue before slice 7 starts.

**Medium: the report is over-read.** It describes differences, names no cause, and says "not known yet" by default.

**Medium: snapshots hold private data.** They stay in the local store and out of logs. Fixtures are invented.

## 5. Dependencies and Constraints

Order: 1, 2, 3, 4, then 6, 7, 8, 9 and 10. Slice 5 runs beside slices 1 to 4. Slice 10 needs 6, 7, 8 and the snapshot. `plt-15` has no dependency and must be live before `plt-07`. `plt-16` follows `plt-12` and comes before `plt-14`.

Before the first deploy, patches carried only by a deployed copy (from open pull requests #406 and #421 when the research was written) must be merged or applied again. Otherwise a deploy of plain `dev` would drop them. Reservations do nothing without `apply.pacing.dailyTarget`.

| Issue | Handling |
|---|---|
| #519 | Closed by the readiness tool and the before and after level counts, not by a separate review |
| #525 | `plt-07` checks each criterion and closes it. No rebuild |
| #526, #527 | `plt-07` runs the first slot, `plt-14` the rest. Owner gates become measured pass conditions plus a notice |
| #657 | Owns submit checks. Its rule "unknown pay ranks below pay known to be good" is met by the neutral value |
| #658 | Owns the score inside a level. Reuses our pay curve |
| #666 | We supply storage and reporting. Layout, A/B assignment and learning gaps stay there |
| #668 | Its "front of queue" idea must use our position function. We store the posting; the exact text sent stays there |
| #680 | Reuses `postedRange` and pay basis. No second model |

Fixed rules: core holds no owner data. Every send still goes through `evaluateAutoFire()` and `attemptSubmit()`. No submit mode becomes unreachable, and `record_application` is never refused. Level thresholds stay masked, and rule reasons contain no digits. Signed-in boards stay in the visible browser. No new library is needed.

## 6. Grill and review resolutions

| Item | Resolution | Story |
|---|---|---|
| V1 | The posting's pay is `postedRange` | 08, 13 |
| V2 | Red evicts a leveled gig only without a core title or keyword match | 05 |
| H1 | Rules version, automatic re-evaluation, counts per level | 03 |
| H2 | "Pay not posted" position before the lowest level; enters the queue | 05, 06 |
| H3 | Minimum live rows and minimum applications from core; empty day fails | 07, 14 |
| H4 | Filler and claims share one turn order | 09 |
| H5 | Searches are run-plan work items; overdue ones are reported; config tool edits them | 12 |
| H6 | Opening the posting resolves check pay; unresolved never matters for sending | 04 |
| H7 | Filler skips the research gate; the run researches before applying | 06, 07 |
| H8 | Named warnings; 90% complete on new rows | 08 |
| U1, U2 | Check pay never holds a send and sits at the top of its level | 04 |
| U3 | The first market check is useful without replies and says what is unknown | 13 |
| U4 | Measured pass conditions plus a notice; the owner is not asked | 07, 14 |
| C1 | Each fill counts and explains what it left out | 06 |
| P1, P4 | Re-cut into thin stories; first real run is story 7 | all |
| P2 | `get_level_readiness` | 02 |
| P3 | Standing measure and daily warnings | 14 |
| Review 1, 2, 3 | `apply_turns`, two hand-out paths, drain ceilings, preview re-picks | 09 |
| Review 4 | New inference function; old one untouched; hourly unit last | 03 |
| Review 5 | Score leaves the batch output; curve and neutral value | 07, 10 |
| Review 6 | Check-pay handling and `levelEligibility()` in one pull request | 04 |
| Review 7 | One JSON column, live sends only, hash before the transaction | 08 |
| Review 8 | Fill in `runRadar()`; evicted rows revive | 05, 06 |
| Review 9 | Schema first, restart, then write keys | 06, 09 |
| Review 10 | Wilson intervals, mature rows, minimum 10 | 13 |

### Round 2

Tested against one day of real scheduled runs. Round 1 is in `grill-record-r1.md`.

| Item | Resolution | Story |
|---|---|---|
| V3 | *Run* and *reservation* are separate words; new text does not say "slot" | 14, 16 |
| H9 | Readiness blocks the move while `dryRun` is on; the owner decides it once | 07 |
| H10 | Live recording at the time of sending; first-day comparison; a send without a snapshot fails the day | 07, 08 |
| H11 | A gig closed by a scan reopens on a new sighting; an application on record wins | 15 |
| H12 | The employer's page beats the board and sets the level again | 04 |
| H13 | A visit needs proof of a signed-in reading; `needs-login` is its own outcome | 12, 16 |
| U5 | Gigs closed with a reason count; completeness is boards read, not applications | 07, 16 |
| U6 | Import, list again, reserve, apply; same-day finds are counted apart | 12, 14 |
| C2 | A table of rules with a home and a test, before the old prompt goes | 14 |
| P5 | Core's own scheduler reports late, dead and incomplete runs | 16 |
| P6 | The agent that integrates `plt-01` merges or re-applies carried patches before that first deploy, and every activation restarts all clients | 01, all |

## 7. Open Questions

One setting needs the owner before `plt-07`: whether `submitPolicy.dryRun` is turned off. The questions below do not. Each is settled by a measurement inside a story.

1. Which board URLs accept a pay filter? Checked in the visible browser in `plt-12`. [data not provided: no live board was tested]
2. What is the right fill limit? The default is twice the daily target, or 20. The first dry preview may change it.
3. How large is stored posting text? [data not provided: average posting size]. It is kept as long as the application.
4. A title-only import is still not placed in a level, even when it carries pay (`priority-level.ts:28`). Readiness counts these gigs. We change the rule only if the count is large.

## 8. Verification Strategy

Tests first, in the existing vitest suite. The invented gigs in the brief are the first failing tests. The test that matters most is that preview order equals claim order, with shared levels, an empty level, a level at its ceiling, a held platform and two lanes. A second key test proves that installs without levels keep today's order.

```
VERIFICATION PLAN:
  Tools: vitest, tsc --noEmit, npm run eval:apply, existing dashboard e2e suite
  Platforms: Node server, MCP over stdio, scheduler, local dashboard
  Automated: parsing, inference, levels, ordering, turns, eviction, fill, dedupe,
             store upgrade, snapshots, statistics, version check, MCP hints
  Live: one activation check per story, recorded as counts only
  Not verifying: live boards in CI; whether higher pay gets more replies
```

## 9. Scale Assessment

```
SCALE ASSESSMENT:
  Files affected: ~45-60 including tests (writer's estimate)
  Subsystems: matching, config, store, apply queue, scheduler, sources,
              analytics, MCP, daily report, apply skill
  Migration required: yes, additive only; stored gigs are re-evaluated,
                      applications are not back-filled
  Cross-team coordination: no; coordinate with #657, #658, #666, #668, #680
  Unknowns: 4, each settled inside a story

  RECOMMENDATION: Structured outline written; 16 stories, tdd, base dev
  RATIONALE: Large, with shared contracts and a live cutover that starts early.
```

SCOPE_CLASS: single-epic
