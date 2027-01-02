# Research brief: pay levels and the top end

Epic: make the owner's pay levels decide what GigRadar finds, ranks and applies to.
Base: `origin/dev` at 5bc8e7c8. All pay figures below are invented. Statements about "a live install" describe the kind of problem seen, not that install's data.

## Summary

Most of the ordering machinery (#514-#518, #520-#523) is shipped: levels, reasons, level-first claims, reservations, a read-only batch and an apply skill that follows it. Levels do not yet decide the outcome for three reasons:

1. **Input.** Levels only see `rate`, `employmentType` and `assessment`, and many gigs lack one of them. An hourly gig with no stated type fits no level.
2. **Work.** `list_apply_batch` orders `apply_queue`, not gigs. A well-paid new gig that nobody queued is never in the batch.
3. **Scale.** Inside a level, the queue score stops rising at one pay anchor, scores missing pay as zero, and uses unverified pay as if it were real.

For slices 4 and 5, two metrics engines exist and should be extended. The missing part is storage: no pay ask, no copy of the posting, and no file version for stored resumes.

## Key files and surfaces

| Surface | Role |
|---|---|
| `src/lib/matching/priority-level.ts:25` | `assignPriorityLevel()`: first matching level wins, returns reasons and one `cause` |
| `src/lib/matching/gate.ts:288` | `effectiveEngagementType()`: contract-to-hire flag, then `employmentType`, then yearly pay means full-time, else undefined |
| `src/lib/matching/gate.ts:428` | `normalizeRate()`: the only unit conversion is month to hour, and only with `weeklyHours` |
| `src/lib/matching/comp-detection.ts:9` | Pay anomaly triggers |
| `src/lib/matching/comp-anomaly.ts:49` | LLM check of a flagged pay figure |
| `src/lib/matching/posted-pay.ts:6,14` | `annualPostedPay()` (assumes 40 hours) and `effectiveAnnualPostedPay()` (null when flagged) |
| `src/lib/config/schema.ts:420` | `priorityLevelsSchema`: at most 10 levels, one engagement rule and one rate floor per level |
| `src/lib/apply/queue-ranking.ts:10` | `buildRankKey()`: needs-check, private floor, level rank, score |
| `src/lib/store/apply-queue.ts:287,294` | Rank key comparison; candidates, holds, caps, sort |
| `src/lib/apply/pacing.ts:361,431` | `scoreQueueCandidate()`; rescore and eviction |
| `src/lib/apply/queue.ts:315` | `listApplyBatch()` preview |
| `src/lib/store/apply-reservations.ts:33` | Daily target, per-level counts and `levelCeilings` |
| `src/lib/apply/company-slots.ts:99` | Sibling roles at one employer, ranked by level |
| `src/scheduler/daily-apply.ts` | Scheduled drain; compares rank keys across platforms |
| `src/lib/metrics/application-analytics.ts`, `application-dimensions.ts` | `get_metrics` buckets by resume, pay band, seniority, channel and more |
| `src/lib/analytics/scoreboard.ts` | `get_analytics_scoreboard`: age-adjusted attribution |
| `src/lib/store/applications.ts:32` | What is stored for an application |

## 1. Scheduled runs take work from core (#519, #525, #526, #527)

**Exists**
- `list_apply_batch` and `reserve_apply_slots` (`src/mcp/tools/apply.ts:78`, `src/mcp/tools/pacing.ts:50`).
- `.claude/skills/gigradar-apply/SKILL.md` already uses the batch order, reserves before a form, reports started and blocked, and stops on refusals. #525 is open but looks mostly done. Check its criteria and close it; do not rebuild it.
- `save_config_section` and `propose_config_edit` do accept `apply.priorityLevels` (`src/mcp/tools/config.ts:99`). A `tools/list` call on a current build shows the full schema.

**Why a client did not see the levels field.** An older checkout was serving MCP. Its tool schema has no `apply` section and it lacks `list_apply_batch` and `reserve_apply_slots`. Its `ApplyConfigSchema` is strict, so once levels are saved it also rejects the whole config (`unrecognized_keys`). This is a deployment skew, not a missing schema. Core has no check that catches it.

**Missing**
- **A path from levels to the queue.** Nothing fills `apply_queue` from new gigs by level. `enqueue_application` (`src/mcp/tools/apply.ts:100`) takes one gig at a time. The first #527 criterion (import queued work, deduplicated against the ledger) has no bulk tool.
- **Queue hygiene without ranking config.** Archived, applied and closed gigs leave the queue only in `rescoreAndPruneApplyQueue()`, which the scheduler calls only when paced or when `apply.ranking` is set (`src/scheduler/daily-apply.ts`, `pruneBeforeApply`). `list_apply_batch` never prunes, and `orderedCandidates()` does not check gig status (`src/lib/store/apply-queue.ts:294`). A queue of dead rows would be previewed as work.
- `reserve_apply_slots` does nothing without `apply.pacing.dailyTarget` (`apply-reservations.ts:117`). A cutover that relies on reservations must set a target.
- `submitPolicy.eligibleLevels` (`src/lib/apply/autofire.ts:317`) must list the levels, or auto mode still needs a green, in-band gig. `dryRun: true` makes every passing `check_submit` a refusal (`autofire.ts:610`), so an agent following the skill literally stops on every gig. Setting both is an owner step.

## 2. Levels and ranking

| Need | Exists | Missing |
|---|---|---|
| Two levels side by side | `levelCeilings` caps a level per day, so lower levels can fill the rest | A tie or turn-taking between levels. The rank key compares level position before score (`queue-ranking.ts:19`) |
| Part-time hourly against yearly pay | Month to hour with known hours | Any hour to year comparison. Code comments forbid it as speculative (`gate.ts:427`) |
| Total pay against base | Nothing | `Rate` is min, max and unit only (`types.ts:1223`). No bonus, equity or base/total marker |
| No upper limit | The gate and levels have no ceiling | The scores below stop rising |
| Unknown type | `sources[].assumeEngagementType` (`priority-level.ts:43`) | Use of the title or the pay unit |

**Not-comparable gigs.** The cause is an unknown engagement type, not an odd unit. With no type, contract levels set to `unknownType: "exclude"` are skipped, full-time levels are tried, and an hourly rate cannot become yearly. `cause ??=` keeps the first failure, so the report says "not comparable" and hides "unknown type". In the live sample nearly all of these were hourly gigs with no type, many of them paying well. The rest were monthly gigs without hours and contracts quoted per year. Fractional boards are the main origin: the FractionalJobs, GoFractional, Braintrust and A.Team adapters never set `employmentType`, and Fractionus sets it only for one exact label (`fractionus.ts:305`).

Checked by running the code with invented gigs:

| Gig | Result today |
|---|---|
| $100-$120 an hour, no type | No level, `not-comparable` |
| "Fractional Lead", no type, no pay | A full-time level that includes unposted pay |
| Fractional, $9,000 a month, no hours | No level, `not-comparable` |
| Contract, $220,000 a year | No level, `not-comparable` |
| Full-time, $220,000 a year, `title-only` | No level: the title-only return comes before pay is read (`priority-level.ts:29`) |

**Where pay stops counting**
- `scoreQueueCandidate()`: `min(1, pay / payAnchorAnnual)` (`pacing.ts:386`). With the default anchor, $400,000 and $800,000 score the same.
- Gate score: capped at `highRate * 1.5` (`gate.ts:466`).
- Missing pay scores 0 (`pacing.ts:386`), against the rule recorded on #657 and #658.
- Hourly pay is annualized at 40 hours even when `weeklyHours` is known (`posted-pay.ts:3`).

**Pay anomaly rules.** They flag; they never skip.
- Triggers: hourly over 1,000, yearly under 20,000, monthly outside 500-50,000, or listing text that mentions another unit. **There is no upper check for yearly pay**, so a nine-digit salary is not flagged.
- The text check is broad. "Salaried, not an hourly role" is enough to flag a yearly figure.
- A flagged gig loses its pay for levels (`priority-level.ts:69`), rank buckets and rate checks. A real high salary can therefore drop out of its level because the description says "hourly". This is the closest thing to an "implausible pay" penalty.
- `owner-confirmed`, `confirmed-extreme` and `unit-corrected` restore the pay (`resolve_comp_anomaly`, `src/mcp/tools/gigs.ts:577`).

**One nine-digit case is a parser gap.** `parseLaddersPay("$150,000 - $180,000k/yr")` returns a maximum of 180,000,000: the `k` is applied to a figure that is already in full (`ladders-parse.ts:70`). The Ladders, match-board and We Work Remotely readers share this parser. A figure of 10,000 or more followed by `k` can be corrected at parse time. A general check should flag such data for review and keep the gig.

**Bugs to fix before raising any cap**
- `scoreQueueCandidate()` calls `annualPostedPay()`, not the effective version (`pacing.ts:385`), so flagged pay still counts. The cap hides this today. The auto-draft sort does the same (`src/scheduler/index.ts:397`).
- The daily brief and company slots divide by the best pay in the set (`daily/brief.ts:90`, `company-slots.ts:106`). One unflagged typo pushes every other gig's pay score to about zero.
- `rescoreAndPruneApplyQueue()` writes `pay_top` as the raw posted maximum (`pacing.ts:498`), while `refreshQueuePay()` and `enqueueGigForApply()` store a yearly figure. An hourly 120 then sorts below any salary in the SQL tie-break.
- Red tier or a low fit score evicts a queued gig even when it has a level. Only the out-of-band rule respects the level.

**Interlacing touches five places** that read level position: the rank key, `compareApplyRankKeys()` in the daily drain, company slots, reservation counts, and the batch preview. The preview simulates claims, so turn-taking based on counts must advance in memory there too (`reservationPlan().take()` already does).

## 3. High-pay sourcing

| Source | Can search by pay | Returns pay | Notes |
|---|---|---|---|
| Himalayas, public search | Yes: `salary_min`, `salary_max`, `salary_required` (`board-mcp/search-filters.ts:18`) | **No.** `readHimalayas()` drops pay and description (`public-job-search.ts:48`) | Pay-aware search and usable pay are in different paths |
| Himalayas, feed | Only what `settings.feedUrls` carries | Yes, with type and description | Used when public search is off or returns undefined |
| Dice, public search | No pay argument in the schema | No | |
| LinkedIn, guest | No. Only keywords and job type; default is contract and part-time (`linkedin.ts:56-70,162`) | No | Full-time top roles are outside the default search |
| LinkedIn, signed-in | No. Keywords and Easy Apply only (`linkedin-feed.ts:16`) | No | |
| Built In | No. One category, one page (`builtin.ts:30`) | Yes | |
| Axial Search | No, reads the full list | Yes, with type | Strong source for posted high pay |
| We Work Remotely, Remotive | No | When the text states it | |
| Ladders, Wellfound and other signed-in boards | Through owner `searchUrls` (`job-boards.ts:289`) | When the card shows it | Owners may have these disabled |
| TalentHop, Jobgether (match boards) | Preference check has a pay floor (`match-board-setup.ts:119`) | When the card shows it | The floor comes from the lowest profile minimum, not from levels |
| FractionalJobs | No | Plain hourly and `K/mo` ranges only | OTE, commission and mixed ranges are dropped (`fractionaljobs.ts:335`) |
| GoFractional, Fractionus, Braintrust | No | Yes, usually with hours | No type (see section 2). Some rates are board estimates |
| A.Team | No | Not from the adapter | |
| Workday boards | Only the site's own facets | No | |

**Missing:** a source-neutral "search for this pay" setting, any link from levels to a source's search, and per-source reporting of posted pay and top-level yield. No MCP tool edits an existing source's settings; `add_source` and `set_source_enabled` are the only source writes found.

**Constraints:** RULE 0 keeps signed-in boards in the visible browser. For those, this slice can build the search URL and import what an agent reads. Do not add headless fetching. URL parameters for pay on third-party boards were not tested here.

## 4. Market check

**Exists: extend these**
- `computeApplicationAnalytics()`: buckets with counts, response time, a `smallSample` flag and no rank below `applicationAnalytics.minimumApplications` (default 10). It already has pay band, resume, channel, role family and seniority.
- `withApplicationDimensions()` already attaches `levelId`, but level is not one of the `DIMENSIONS`.
- `getAnalyticsScoreboard()`: separates applications at least 10 days old from recent ones, and has resume, role track, channel and approach.
- `backfill_application_approach` (PANT-3577) is shipped. If `approach` is empty everywhere, the backfill has not been run. That is a data step, not a build.

**Not useful here:** `get_market_forensics` covers reposts, ghosting and scams, not pay. `list_application_cohorts` holds estimated counts that metrics leave out on purpose.

**Missing**
- **A pay ask on the application.** `ApplicationDetails` has none. Some asks can be read from `answersUsed`, for a minority of rows.
- **The band and level at the time of applying.** Analytics read the gig's current `rate` and `priorityLevel`. A later scan overwrites the rate, including with null (`store/gigs.ts:384`), and recompute rewrites levels. Past results would change whenever the levels do.
- **Ask against band** (below, lower, upper, above) with a "not posted" bucket.
- **One notion of "reply".** The two engines count differently: `responded` includes rejections, while the scoreboard's `positiveStage` does not.
- **Uncertainty.** A minimum of 10 applications is too low when replies are rare. With replies near 2%, zero in 40 proves little. Show counts and an interval, require a minimum number of replies as well, and default to "not enough data".

**Bug:** `maturePositiveRate` divides all positives by mature applications only (`scoreboard.ts:430`). Early positives can push it over 100%.

**Expected result:** in the live sample, positives are far too few for any winner by pay, level or resume, and most applications have no posted pay. The first version should mainly say what is missing and make new rows complete.

## 5. Exact resume and posting on every application (#666)

**Exists**
- Tailored resumes keep Markdown, PDF, `pdf_sha256` and a link from the application (`store/tailored-resumes.ts`, `applications.tailored_resume_id`).
- Stored resumes have an id, label, path and upload time (`types.ts:186`). The submit adapter already hashes the file it sends (`submit/adapter.ts:57`) but the hash is not saved.
- `chooseResume()` returns the resume and the reason.

**Missing**
- `applications.resume_used` is free text, an id or a filename. The tool accepts null silently, and #666 asks it to say so.
- No resume registry with hashes, no alias map for old names, no layout or variant field.
- No posting snapshot. The description lives only on the gig, and a later scan can replace it (`store/gigs.ts:389`).
- Repeat calls keep the first `resume_used` (`applications.ts:351`), so a wrong first value needs a correction path.

`recordApplication()` is the shared write path for the tool, submit runner and apply loop, so the snapshot belongs there. `import_applications` and tracker syncs also create rows. Mark a missing snapshot as unknown; never fill it from today's posting.

## Overlap with open issues

| Issue | Overlap | Suggested handling |
|---|---|---|
| #519 | Config is owner work | Close after the owner reviews the unleveled share |
| #525 | Skill and docs look shipped | Verify and close |
| #526, #527 | Slice 1 | Keep as owner gates; add queue filling and the version check as core stories |
| #657 | Unknown pay as its own marker; posting details in `check_submit`; re-rank when pay is learned | Owns submit-check behavior. Reuse its marker |
| #658 | Five-part score, unknown parts, no penalty for missing pay | **Conflicts with slice 2 if built apart.** Slice 2 owns level order, unit comparison and data errors; #658 owns the score inside a level. Agree on one pay function |
| #666 | Slice 5 | Slice 5 is its storage and report. Skills-first layout, A/B assignment and learning gaps stay in #666 |
| #668 | Front of queue for priority sources; exact text sent | Share the rank key design and the application snapshot |
| #680 | `pr-02` keeps pay terms and hours; `pr-03` builds market ranges | Share the pay fields and posted-band comparison. Do not add a second price model |
| #524 | Daily target and limits report | Can show level counts; no pay analysis |

## Patterns and constraints

- The core knows no owner values. New thresholds, pairings and hour assumptions belong in config. `atLeast` values are masked in MCP output, and rule reasons must contain no digits (`store/gigs.ts:98`). Market check output will show pay to the owner, so it needs its own privacy decision.
- Without levels, today's order must stay as it is (`queue-ranking.ts:27`).
- `submitPolicy`, the kill switch and caps still decide every send. `record_application` is never refused.
- `recomputePriorityLevels()` skips archived gigs and keeps manual levels. Applied gigs are recomputed, which is why level at apply time must be stored.
- New columns follow `ensureColumn()` in `store/db.ts`. Changes to the apply engine or answer recall also need `npm run eval:apply`.
- `gate.ts:427` and the board adapters avoid guessed pay on purpose. An hours-based comparison needs a stated basis (listed hours or an owner default) and a reason the owner can read.

## Risks

| Severity | Risk | Mitigation |
|---|---|---|
| High | Core ordering goes live over an empty or stale queue | Build queue filling and status filtering first; compare in #526 |
| High | Mixed builds on one store: an old server rejects the new config or offers old tools | Show the build and schema version, warn on mismatch, restart clients at cutover |
| High | Raising pay caps lets a typo take the top | Fix parsing, flagged pay and best-pay scaling first |
| Medium | A deployed copy can carry patches from open PRs (#406, #421 at the time of writing), so deploying plain `dev` would drop them | Merge or re-apply them before cutover |
| Medium | Interlacing differs between claim, preview, drain and slots | One shared ordering function, with a test that preview equals claims |
| Medium | Slice 2 and #658 build two scores | Settle ownership before stories are written |
| Medium | The report is read as proof with few replies | Counts, intervals and "not enough data" by default |
| Medium | Saved postings and pay asks are sensitive | Keep them local; invented fixtures only |
| Low | The 10-level limit blocks finer levels | Pair levels instead of adding more, or raise the limit |

## Inconsistency risk signals

`inconsistency_risk_signals`:

- **Hidden assumption** | requirement 1 | "Scheduled runs take work from core's order" assumes the queue holds the work. Levels are on gigs; order applies only to queued rows.
- **Vocabulary mismatch** | `cause: "not-comparable"` | Mostly means the engagement type is unknown.
- **Vocabulary mismatch** | "level", "tier", "band", "rank bucket" | Four gradings. Eviction and auto-submit still use tier and band.
- **Vocabulary mismatch** | "reply" | Includes rejections in one metrics engine and not in the other.
- **Unresolved tension** | #657 body against its comment, #658 and `pacing.ts:386` | Unknown pay must not lower a job; the shipped score gives it zero.
- **Unresolved tension** | requirement 2 against `gate.ts:427` | The epic asks for hour to year comparison; the code forbids it as speculative.
- **Unresolved tension** | "no implausible-pay skip" against anomaly flags | A flag does not skip, but it removes the pay and can move the gig down.
- **Posture mismatch** | `dryRun: true` with an apply skill that stops when `allowed` is false | Followed literally, nothing is ever sent.
- **Convention violation** | `pay_top` | Yearly in most writers, raw unit in the rescorer.
- **Hidden assumption** | requirement 4 | Assumes enough replies to judge pay. Current samples do not support that.

## Open questions

**Answered by the code**
- *Is `apply.priorityLevels` missing from the MCP schema?* No. An older build was serving.
- *Does the anomaly code skip high pay?* No. It hides the pay of flagged gigs, and yearly pay has no upper trigger.
- *Can a level ceiling stand in for interlacing?* Partly. It caps a level for the day but does not mix two within a run.
- *Is a new metrics module needed?* No.

**For the owner or the design discussion**
1. Interlacing: strict alternation, a ratio, or one shared rank sorted by score? What happens when one level is empty?
2. Which hours apply when an hourly gig states none? Is part-time pay compared as money per year, per hour worked, or by level position only?
3. When only base pay is posted, is it compared with a total-pay floor as is, or marked "base only" and kept in place?
4. Should a title such as "Fractional" set the type for levels only, or also for the gate and pay ask?
5. Should an explicitly configured level protect a queued gig from red-tier and low-fit eviction?
6. Who fills the queue: every scan for chosen levels, or the run itself?
7. What sample size and minimum number of replies allow a comparison to be named?

## Recommendation (writer's synthesis)

1. **Data first:** type inference, the `k` parse fix, a yearly upper flag, narrower text matching, effective pay everywhere, and one yearly `pay_top`.
2. **Snapshot early:** store resume version, posting, band, level and ask on new applications. Every day without it loses data that cannot be recovered.
3. **Order:** interlacing and part-time comparison in one shared function, then the uncapped pay part.
4. **Feed and queue:** level-based queue filling, then pay-aware searches per source.
5. **Cutover:** version check, #526, #527.
6. **Market check:** level, ask and band dimensions on the existing analytics.

## Confidence and validation

- **High:** ordering, anomaly, parser and scoring behavior. Read in source, and the key cases were run with invented data on a close variant of this base whose matching, pacing and pay-parsing code is the same.
- **High:** MCP schema finding. `tools/list` was compared between an old and a current build.
- **Medium:** adapter table. Read from source; no live board was called.
- **Medium:** #525 completeness. The skill text was read; each criterion was not tested.
- **Low:** pay filters on boards beyond those in our schemas.

Validation note: checked codebase, GitHub issues and a read-only store sample. No new library is proposed, so no external library lookup was run. No tests were run because this change adds only this document.
