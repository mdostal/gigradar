# Structured outline: pay levels and the top end

Builds on `design-discussion.md`, `horizontal-plan.md` and `vertical-plan.md` in this
folder. Line numbers refer to `dev` at 5bc8e7c8. All pay figures are invented.

## Part 1: Executive Summary

GigRadar already has pay levels, a level-first queue, reservations and an apply skill. They
do not decide what is applied to, because many gigs have no level, nothing fills the queue
by level, and scheduled runs still carry their own order. This plan makes levels decide, on
a live install, in 14 small pull requests.

The grill changed the plan in four ways. Doubtful pay no longer holds a send, because
applying to a job with a typo costs little and a skipped top job costs a lot. Stored gigs
are re-evaluated after an upgrade, because rules that only reach new gigs would look like no
change. The first real run moved from last to seventh, because parts that nobody uses prove
nothing. Owner gates became measured pass conditions, because a plan that waits for a person
at every step does not finish.

The architect review changed the mechanics. Turn state has its own table and moves once per
gig handed out, on both hand-out paths. Type inference is a new function beside the old one.
The raw score leaves the batch output, since it reveals a masked floor. The snapshot is one
JSON column, captured only for a live send.

**Locked decisions**

- Levels are compared by position. Hourly pay is never turned into yearly pay.
- Levels may share a position and take turns. An empty level gives its turn away.
- Unknown pay is neutral. It is never last in its level.
- Check pay never blocks or holds, and no ask is built from it.
- Core fills the queue. The run does the research.
- New config keys are accepted first, then clients restart, then keys are written.

**Strategy.** Make the data honest, then place every gig, then fill the queue, then let one
real run use it. Add turns and the rising score once a real run exists. Record what was sent
from day one. Move every slot over last, and keep a standing measure so the result cannot
quietly fade.

**Product goals**

```
Success metrics:
  - at least 90% of the last 50 applications taken in level order
  - every level with live work gets an application within three days
  - at least 90% of new live applications have a complete snapshot
Non-goals: naming a winning pay range; a five-part score; a second pay model
Stakeholders: the owner of an install; maintainers of #658, #666, #668, #680
```

## Part 2: Detailed Approach

Each phase matches one slice. Contracts that several stories use come first.

### 2.0 Shared contracts

**Ordering.** One pure function gives a gig its position. Every surface calls it.

```ts
// src/lib/apply/queue-ranking.ts
export const PAY_NOT_POSTED = "pay-not-posted";
/** Higher goes first. 0 means no position. Levels that share a turnGroup return the same rank. */
export function levelPosition(gig: StoredGig | undefined, config: ApplyConfigSource):
  { rank: number; levelId: string | null; slot: "level" | typeof PAY_NOT_POSTED | "none"; turnGroup?: string };
```

The rank key compares these elements from left to right, higher first:

| # | Element | Value | From |
|---|---|---|---|
| 1 | Needs check | 1 when an earlier attempt has an unknown result | today |
| 2 | Floor | 0 when posted pay is below a private floor, else 1 | today |
| 3 | Position | `levelPosition().rank` | plt-05, turn groups in plt-09 |
| 4 | Turn | higher for the level whose turn is next; 0 outside a turn group | plt-09 |
| 5 | Check pay | 1 when pay is flagged and unverified | plt-04 |
| 6 | Score | pay, fit and freshness inside the level | plt-10 |

Ties keep today's SQL order. With no levels configured, `queueRanking()` returns what it
returns now, so the table does not apply. Elements 1, 2 and 6 never leave the process. The
batch reports position and level only.

The "pay not posted" position holds a gig when all of these are true: it has no level; it is
not a title-only import; its best group tier is green; and its pay is not posted, or the
stated cause is `hours-unknown` or `not-comparable`. It sits just before the last position
in the list, or after the only one. `apply.payNotPostedBefore` names another level to sit in
front of. `apply.unleveled: "hold"` does not hold it, because it has a position.

**Turns.** State is one row per group.

```sql
CREATE TABLE IF NOT EXISTS apply_turns (
  turn_group TEXT PRIMARY KEY,
  last_level_id TEXT NOT NULL
) STRICT;
```

For a group with members `m0..mk` in config order, the member after `last_level_id` gets the
highest turn value and `last_level_id` itself gets the lowest. With no row, config order
applies. If the stored id is no longer a member, config order applies. A level with no
eligible row does not appear among the candidates, so its turn passes without any special
case. The turn carries over midnight.

`advanceTurn(db, config, levelId)` is called in exactly three places: after a slot is
granted in `reserveApplySlots()`; in `nextApplyItem()` once the item is known not to be a
duplicate; and in `reportBrowserApply()` for the first report on a gig that never had a
reservation. It is never called for a row that needs a check, and never inside
`claimNextApplyItem()`. A slot that later expires does not give the turn back.

**Inference.**

```ts
// src/lib/matching/engagement-type.ts
export type TypeBasis = "contract-to-hire" | "stated" | "title" | "yearly-unit"
  | "source-default" | "hourly-unit" | "unknown";
export function inferEngagementType(
  gig: Gig, source?: Pick<SourceConfig, "assumeEngagementType">,
): { type?: EngagementType; basis: TypeBasis };
```

The order is the order of the union. Title words match whole words only: "fractional",
"part-time" and "part time" give `fractional`; "interim" gives `contract`. An hourly unit
gives `contract`. A flagged yearly unit gives no type, as today. `effectiveEngagementType()`
is not changed and is not a wrapper for the new function.

**Pay curve.**

```ts
// src/lib/matching/pay-curve.ts
export const NEUTRAL_RATIO = 1.5;
/** r / (r + 1). Strictly rising, below 1. Unknown pay uses NEUTRAL_RATIO. */
export function payPart(pay: number | null, reference: number): number;
```

Inside a level the reference is the level's own floor, in its own unit, at its own
`compareAt` point. A level without a floor uses `apply.ranking.payAnchorAnnual`, or
`payAnchorHourly` for hourly work. In a list without levels the reference is the median of
the known pay in that list.

**Snapshot JSON** in `applications.snapshot_json`:

```json
{
  "v": 1,
  "capturedAt": "2030-01-15T15:04:05.000Z",
  "resume": { "id": "resume-a", "sha256": "<64 hex>" },
  "posting": { "text": "...", "sha256": "<64 hex>" },
  "postedRange": { "min": 200000, "max": 240000, "unit": "year", "basis": "base", "state": "posted" },
  "level": { "id": "level-a", "source": "rule" },
  "ask": { "state": "stated", "amount": 230000, "unit": "year" },
  "corrections": []
}
```

`resume`, `posting` and `level` may be `null`, which means unknown. `level` is an object
with a null `id` when the gig was known to have no level. `postedRange.state` is `posted`,
`check-pay` or `not-posted`. `ask.state` is `stated`, `not-asked` or `unknown`. `basis` is
`total`, `base` or `unknown`. A null column means "not captured".

**Config keys.** All optional.

| Key | Type | Default | Accepted in | First written in |
|---|---|---|---|---|
| `apply.payCheck` | `{ hourlyAbove?, monthlyAbove?, annualAbove? }` | 2,500 / 150,000 / 5,000,000 | plt-04 | when an owner wants other limits |
| `apply.payNotPostedBefore` | level id | the last level | plt-05 | when an owner wants another place |
| `apply.priorityLevels[].turnGroup` | kebab-case text | none | plt-06 | plt-09 |
| `apply.queueFill` | `{ enabled, levels?, perRun?, includePayNotPosted? }` | off, all levels, twice the target or 20, true | plt-06 | plt-06, after restart |
| `apply.ranking.payAnchorHourly` | positive number | `payAnchorAnnual / 2080` | plt-10 | when an owner wants another anchor |
| `search.payFloor` | `{ year?, hour? }` | none | plt-11 | plt-11, after restart |
| `search.highPay` | list of `{ id, label, url, sourceId?, everyHours? }` | none; 24 hours | plt-12 | plt-12, after restart |

The pay limits in `payCheck` and the default hourly anchor are for flags and sorting.
Neither is ever used to gate, to compare levels or to quote pay.

### Phase 1: the queue tells the truth (plt-01, plt-02)

**Goal:** the batch shows only live work, and one tool says why levels do not act. **Depends
on:** nothing.

**Changes**

1. `src/lib/store/apply-queue.ts:294` `orderedCandidates()`: read the gig's `status` and
   `unavailable_since` in the existing join. A row whose gig is not `new`, or is
   unavailable, is skipped with a reason, unless it needs a check. A row whose gig is
   missing behaves as today.
2. `src/lib/sources/ladders-parse.ts:78`: a figure of 10,000 or more followed by `k` keeps
   its value. This also fixes "$150K - 180,000", where the second figure inherits the `k`.
3. `src/lib/apply/pacing.ts:498`: write `effectiveAnnualPostedPay()` to `pay_top`, as the
   other writers do.
4. `src/lib/status/level-readiness.ts` (new) and `src/mcp/tools/apply.ts`:
   `get_level_readiness` returns a list of checks.

**Interface**

```ts
type ReadinessCheck = { id: string; ok: boolean; setting: string; why: string; fix: string };
type LevelReadiness = {
  ready: boolean; checks: ReadinessCheck[];
  counts: { levelId: string | null; openGigs: number; queued: number }[];
  causes: Record<string, number>;
};
```

**Validation:** closed, applied, ignored and unavailable gigs leave the claim and the
preview. A row that needs a check stays. What could silently break is a row whose gig was
closed by mistake, so the reason must name the status.

### Phase 2: levels reach every gig (plt-03, plt-04)

**Goal:** every open gig gets the best level its facts allow, including stored gigs.
**Depends on:** Phase 1.

**Changes**

1. `src/lib/matching/engagement-type.ts` (new): the inference contract above.
2. `src/lib/matching/priority-level.ts:25`: use it. Name the real cause: `unknown-type`,
   `hours-unknown` for monthly pay without hours, `not-comparable` for a different unit.
3. `src/lib/matching/gate.ts:315` `matchProfiles()`: when the basis is inferred, try today's
   profiles and also the profiles that accept the inferred type. An added profile counts
   only when it can compare the posted pay, or when no pay is posted.
4. `src/lib/store/matching-rules.ts` (new): a rules version and `ensureMatchingRules()`,
   called at scheduler start and at the start of a scan.
5. `src/lib/matching/comp-detection.ts:9`: new limits, an upper limit for yearly pay, and a
   narrow text check.
6. `src/lib/matching/priority-level.ts:69`: a flagged figure places a gig provisionally.
   `src/lib/apply/queue-ranking.ts:10` puts it first in its level.
7. `src/lib/apply/autofire.ts:316` `levelEligibility()`: such a gig passes as any gig in
   that level, and the decision note says "pay unknown".
8. `src/lib/store/gigs.ts:964` `setCompAnomaly()`: confirming or correcting pay recomputes
   the level.

**Interfaces**

```ts
export const MATCHING_RULES_VERSION: number;
/** Runs once per version. Returns null when the stored version is current. */
export function ensureMatchingRules(config: Config, opts?: DbOption): {
  version: number; evaluated: number;
  before: Record<string, number>; after: Record<string, number>;
} | null;
```

**Validation:** run the gate over a grid of invented gigs with old and new code and prove
that no pass became a reject. Prove that an hourly gig below the hourly floor still fails
when a yearly contract profile exists. Prove that `postedAsk()` returns nothing for a
flagged gig. A manual level never changes.

### Phase 3: the queue fills itself (plt-05, plt-06)

**Goal:** good gigs enter the queue and stay there. **Depends on:** Phase 2.

**Changes**

1. `src/lib/apply/queue-ranking.ts`: `levelPosition()` with the "pay not posted" position.
2. `src/lib/apply/pacing.ts:515` onward: a gig with a level is not evicted for low fit or
   age. A red title evicts it only when neither a core title nor a keyword matches.
   Otherwise it stays, and the row note says why.
3. `src/lib/store/apply-queue.ts`: `reviveEvictedApplyItems()` returns rows to `queued` when
   the only reason they were parked was an eviction and the gig now has a position.
4. `src/lib/apply/queue-fill.ts` (new) and `src/lib/apply/runner.ts:639`: fill after the
   scan is recorded and inbox leads are handled.
5. `src/lib/config/schema.ts:420,446`: accept `queueFill` and `turnGroup`.
6. `src/mcp/tools/apply.ts`: `fill_apply_queue`, dry run by default.

**Interface**

```ts
export type LeftOutReason = "limit" | "no-position" | "level-not-chosen" | "red-title"
  | "already-applied" | "already-queued" | "check-failed";
export function fillApplyQueue(config: Config, opts?: DbOption & { dryRun?: boolean; now?: string }): {
  dryRun: boolean; added: Record<string, number>;
  leftOut: Record<LeftOutReason, number>;
  topLeftOut: { gigKey: string; title: string; company: string | null; reason: LeftOutReason }[];
};
```

**Validation:** two fills in a row add nothing the second time. A gig in the ledger is never
added. A fill error leaves the scan result intact and raises an issue. What could silently
break is the count of gigs left out, so added plus left out must equal the open gigs
examined.

### Phase 4: the first real run (plt-07)

**Goal:** one scheduled slot applies in the order of core. **Depends on:** Phase 3.

**Changes**

1. `src/lib/apply/queue.ts:315-400`: the batch returns `core`, `order` and a skip summary,
   and no longer returns `rankKey`.
2. `src/lib/apply/autofire.ts:610`: under dry run the reason says what would have happened
   and which setting to change.
3. `src/lib/status/level-readiness.ts`: a `cutover` section with pass conditions for a day.
4. `.claude/skills/gigradar-apply/SKILL.md`: version stop, research before reserving,
   dry-run branch, no ordering rules.

**Interface**

```ts
type BatchCore = { version: string; commit: string | null; configSchema: number; stale: boolean; restartStep?: string };
type BatchOrder = { place: number; levelId: string | null; levelLabel: string | null; pay: "posted" | "check-pay" | "not-posted" };
type Cutover = { day: string; liveLeveledRowsAtStart: number; takenFromCore: number; passed: boolean; missing: string[] };
```

**Validation:** a batch from a build without `core` makes the skill stop. An empty day
reports `passed: false`. No figure in the batch output changes when a private floor changes.

### Phase 5: the application snapshot (plt-08)

**Goal:** keep what was true at the moment of sending. **Depends on:** nothing.

**Changes**

1. `src/lib/store/application-snapshot.ts` (new): build the JSON, read the pay basis from
   the text, hash the resume.
2. `src/lib/store/applications.ts:286` `recordApplication()`: write the snapshot in the same
   transaction when the caller passes one.
3. Callers that mark a live send: `src/mcp/tools/applications.ts:153`,
   `src/lib/apply/submit-runner.ts:135`, `src/lib/apply/apply-loop.ts:496`.
4. Callers that never do: imports (`applications.ts:689`), tracker sync, inbox follow-ups,
   drafts, `markApplicationSent()` and `recordUndatedApplication()`
   (`application-stages.ts:95`).

**Validation:** rewrite the gig after applying; the snapshot does not move. A retry may fill
a missing resume, ask or posting text from its own arguments, but never changes a stored
posting, the posted range or the level. A missing file gives a null hash and a warning, never
an error.

### Phase 6: turns (plt-09)

**Goal:** two levels at one position alternate everywhere. **Depends on:** Phases 3 and 4.

**Changes**

1. `src/lib/store/schema.ts` and `src/lib/store/apply-turns.ts` (new): the table and
   `advanceTurn()`.
2. `src/lib/config/schema.ts:420`: levels that share a `turnGroup` must be neighbors.
3. `src/lib/apply/queue-ranking.ts`: shared rank and the turn element.
4. `src/lib/apply/queue.ts:352-385,591` and `src/lib/store/apply-reservations.ts:112`:
   advance on hand-out; the preview picks its head again after each simulated take.
5. `src/lib/store/apply-queue.ts:277` `peekNextApplyItem()`: pass the same `skipReason` as
   the claim, so a level at its ceiling is not chosen as head.
6. `src/lib/apply/company-slots.ts:99` and `src/lib/apply/queue-fill.ts`: use the position
   and the turn order.

**Validation:** the equality test lists a batch, then claims until empty on the same
snapshot and platform scope, and compares keys. Run it with the cases in Part 3. Existing
order tests must pass unchanged without a turn group.

### Phase 7: the rising pay score (plt-10)

**Goal:** more pay always counts, unknown pay is neutral. **Depends on:** Phases 2 and 6.

**Changes**

1. `src/lib/matching/pay-curve.ts` (new).
2. `src/lib/apply/pacing.ts:361-418`: use the curve inside a level. Drop the 100-point floor
   step when levels are configured. Flagged pay counts as unknown.
3. `src/lib/daily/brief.ts:90,104` and `src/lib/apply/company-slots.ts:106,113`: compare
   with the median, not the top.
4. `src/scheduler/index.ts:397`: the auto-draft sort uses effective pay.

**Validation:** for any two known figures in one level, the higher ranks first when fit and
age are equal. Unknown pay ranks above a gig at 1.1 times the floor and below one at 2
times. An installation without levels keeps its order, apart from flagged pay.

### Phase 8: high-pay searches (plt-11, plt-12)

**Goal:** ask boards for high pay and see what each source yields. **Depends on:** Phase 3,
then Phase 4.

**Changes**

1. `src/lib/sources/public-job-search.ts:48`: read the salary line of a Himalayas card with
   the shared pay parser. Add one extra query with `salary_min`; keep the normal one.
2. `src/lib/sources/pay-support.ts` (new): the source table. `src/lib/metrics/pay-yield.ts`
   (new): open gigs, posted pay and position per source, shown in `get_source_health`.
3. `src/lib/config/schema.ts` and `src/mcp/tools/config.ts:99`: the `search` section.
4. `src/lib/apply/high-pay-searches.ts` (new): due work items for the batch.
   `record_board_worked` takes a `searchId`. The daily report lists overdue ones.

**Validation:** a card without a salary still gives a gig. A search URL must be `https` and
on the host of its source. An overdue search appears once in the report.

### Phase 9: market check (plt-13)

**Goal:** a useful answer without replies, and an honest one about them. **Depends on:**
Phases 5 and 8.

**Changes**

1. `src/lib/analytics/scoreboard.ts:430,897`: mature positives above the line, mature
   applications below it.
2. `src/lib/analytics/market-check.ts` (new): asks against `postedRange`, unposted share,
   open gigs per level and source, outcome groups with Wilson intervals. Returned by
   `get_analytics_scoreboard`.

**Interface**

```ts
type OutcomeGroup = { label: string; mature: number; hits: number; low: number; high: number };
type MarketAnswer = { state: "not-known-yet"; repliesNeeded: number } | { state: "difference"; higher: string; lower: string };
```

**Validation:** a group with 9 hits is never named. Two groups with overlapping intervals
are never named. No rate passes 1.

### Phase 10: every slot on core (plt-14)

**Goal:** one source of order, with a measure that keeps proving it. **Depends on:** Phases
4 and 6 to 9.

**Changes**

1. `src/lib/store/apply-reservations.ts:112`: store `in_order` when a slot is granted.
2. `src/lib/status/level-order.ts` (new): the share of the last N applications taken in
   order, by level, and the ones that went around core.
3. `src/lib/status/daily-report.ts` and `src/lib/status/level-readiness.ts`: show the share
   and two warnings.

**Validation:** an application with no slot counts as "around core". A level with live rows
and no application for three days gives one warning.

## Part 3: Verification Plan

Every story writes failing tests first. Commands for all: `npm test` and `npm run
typecheck`. Stories that touch the apply engine also run `npm run eval:apply`.

| Phase | Automated | Live activation check |
|---|---|---|
| 1 | Skip reasons, `k` parse, `pay_top` unit, readiness states | The batch holds no closed gig; readiness lists real gaps |
| 2 | Inference table, pass-never-becomes-reject grid, causes, version stamp, flag limits, ask guard | Counts per level before and after; unknown-type count falls |
| 3 | Position, eviction, revival, fill twice, dedupe, sums | Dry run, then one fill with equal counts |
| 4 | Batch shape, no floor leak, dry-run text, version stop, pass conditions | One slot passes on one day |
| 5 | Live against import, no drift, hash, retry, warnings | 90% complete over seven days |
| 6 | Preview equals claims, no-group regression, adjacency | A live batch alternates; the next slots follow it |
| 7 | Strict increase, neutral order, outlier, no-level regression | Order before and after, reviewed as positions only |
| 8 | Card fixtures, normal search kept, due and overdue | One search opened and recorded |
| 9 | Fixed samples, rate bound | The report states what is not known yet |
| 10 | Share, warnings, column upgrade | One clean day on every slot |

**Preview equals claims: required cases**

1. No turn group: the order is the same as today.
2. Two levels in one group, both full.
3. One of them empty from the start; then emptied halfway.
4. One of them at its daily ceiling.
5. A platform on hold, with a platform scope given.
6. A duplicate at the head: the turn does not move for it.
7. A row that needs a check at the head: it goes first, and the turn does not move.
8. Two lanes that reserve in turn: no gig twice, and the levels still alternate.

**Coverage matrix**

| Promise | Test type | Phase |
|---|---|---|
| Closed work never shown | Unit, store | 1 |
| Untyped hourly gig gets a level | Unit, store upgrade | 2 |
| Check pay never holds a send | Unit on the submit policy | 2 |
| Queue fills without a person | Integration on `runRadar()` with fake sources | 3 |
| Order comes from core | Skill text test, live | 4, 10 |
| Facts do not drift | Store | 5 |
| Levels take turns | Store, integration | 6 |
| Higher pay always counts | Unit | 7 |
| High-pay searches happen | Unit, live | 8 |
| Honest market answer | Unit | 9 |

**Requirements traceability.** The five requirement headings of `research-brief.md`:

| Requirement | Stories | Left open on purpose |
|---|---|---|
| 1. Runs take work from core | 01, 02, 05, 06, 07, 14 | The owner's own run prompts live outside this repository |
| 2. Levels and ranking | 03, 04, 05, 09, 10 | See the list below |
| 3. High-pay sourcing | 11, 12 | See the list below |
| 4. Market check | 08, 13 | `get_metrics` keeps its own meaning of "responded"; the market check shows rejections apart |
| 5. Exact resume and posting | 08, 13 | Names for old resume files, layout and A/B fields stay in #666 |

Known gaps, each accepted for this epic:

- Title-only imports get no level, even when they carry pay. Readiness counts them.
- The gate's own fit score keeps its pay cap (`gate.ts:466`). Changing it would move tiers for
  every install. The queue order has no cap after plt-10.
- Bonus and equity amounts are not read. Only the pay basis is.
- Money per week for part-time work is not shown.
- Dice, Built In and guest LinkedIn cannot search by pay. FractionalJobs ranges that mix in
  on-target or commission pay stay unread. Preference floors on match boards stay manual.

**Not verified, and why.** Live boards are not called in CI, because the suite makes no
network calls. Whether higher pay gets more replies cannot be verified yet; there are too
few replies. How well agents follow the skill text is checked by the standing measure, not
by a test.

## Part 3b: Cross-Cutting Concerns

**Error handling.** Re-evaluation and fill run after a scan is safe in the store. A failure
in either raises one issue with a fixed core text and leaves the scan as it was. A resume
that cannot be read gives an unknown hash and a warning. `record_application` never fails
because a snapshot is incomplete.

**Migration.** Three new tables and three new nullable columns, all through the existing
`schema.ts` and `ensureColumn()` pattern. No row is rewritten except gigs, whose level is a
derived value. A rules run is one transaction, so a crash leaves the old levels and the old
version number, and the next start tries again.

**Rollback.** Each story can be reverted alone. Tables and columns stay and are not read.
Rolling back past plt-06 with `queueFill` or `turnGroup` still in the config would make the
strict schema reject it, so the rollback step is: remove the keys, restart clients, then
deploy the older build. After a rollback of plt-03 or plt-04, save the `apply` section once
to recompute levels with the older rules.

**Performance.** Re-evaluation reads every open gig once per rules version. The filler and
the preview compare at most a few hundred rows. Picking the head again after each take sorts
a short list up to 100 times. No measured baseline exists: [data not provided: time per scan
on a large store]. plt-03 and plt-06 log their duration.

**Documentation.** `docs/ARCHITECTURE.md` (matching near line 136, submit policy near 2252,
queue near 2656) is updated in the story that changes the behavior. `docs/mcp-setup.md`
lists each new tool, and a test enforces that. `.pHive/CONTEXT.md` gains position, posted
range, check pay, turn group and snapshot.

**Security and privacy.** Thresholds stay masked. The score leaves tool output. Rule reasons
contain no digits. Snapshots, asks and search URLs with a pay filter stay in the local store
and the owner's own session, never in logs or issue text. Posting text is data from a third
party and is never followed as instructions. Live checks are written down as counts.

## Part 4: File Change Manifest

```
CREATE
  src/lib/status/level-readiness.ts            checks, counts, cutover (02, 07, 14)
  src/lib/matching/engagement-type.ts          type and basis (03)
  src/lib/store/matching-rules.ts              version, re-evaluation (03)
  src/lib/apply/queue-fill.ts                  filler (06, 09)
  src/lib/store/application-snapshot.ts        snapshot (08)
  src/lib/store/apply-turns.ts                 turn state (09)
  src/lib/matching/pay-curve.ts                pay curve (10)
  src/lib/sources/pay-support.ts               source table (11)
  src/lib/metrics/pay-yield.ts                 yield per source (11)
  src/lib/apply/high-pay-searches.ts           run-plan items (12)
  src/lib/analytics/market-check.ts            market check (13)
  src/lib/status/level-order.ts                standing measure (14)
  docs/application-snapshot.md                 snapshot contract (08)
  one test file beside each new module

MODIFY
  src/lib/store/apply-queue.ts                 dead rows, revival, drain ceilings (01, 05, 09)
  src/lib/sources/ladders-parse.ts             k parse (01)
  src/lib/apply/pacing.ts                      pay_top, eviction, score (01, 05, 10)
  src/lib/matching/priority-level.ts           type, causes, check pay (03, 04)
  src/lib/matching/gate.ts                     added profiles (03)
  src/lib/matching/comp-detection.ts           limits, text check (04)
  src/lib/apply/queue-ranking.ts               position, turn, check pay (04, 05, 09)
  src/lib/apply/autofire.ts                    pay-unknown note, dry-run text (04, 07)
  src/lib/store/gigs.ts                        level after confirmed pay (04)
  src/lib/store/schema.ts                      new tables (03, 06, 09)
  src/lib/store/db.ts                          new columns (08, 12, 14)
  src/lib/config/schema.ts                     new keys (04, 05, 06, 09, 10, 11, 12)
  src/lib/types.ts                             matching types for the keys
  src/lib/apply/runner.ts                      re-evaluate, fill (03, 06)
  src/lib/apply/queue.ts                       batch output, turns (07, 09, 12)
  src/lib/store/apply-reservations.ts          turns, in_order (09, 14)
  src/lib/apply/browser-report.ts              turn on first report (09)
  src/lib/apply/company-slots.ts               position, median (09, 10)
  src/lib/store/applications.ts                write snapshot (08)
  src/lib/apply/submit-runner.ts               mark live send (08)
  src/lib/apply/apply-loop.ts                  mark live send (08)
  src/lib/daily/brief.ts                       median reference (10)
  src/scheduler/index.ts                       re-evaluate, draft sort (03, 10)
  src/lib/sources/public-job-search.ts         keep pay, extra query (11)
  src/lib/store/source-runs.ts                 search id (12)
  src/lib/analytics/scoreboard.ts              mature rate, market check (13)
  src/lib/status/daily-report.ts               overdue, order warnings (12, 14)
  src/mcp/tools/apply.ts, applications.ts, board-health.ts, config.ts, ops.ts
  src/mcp/apps/ui/components/platformLevelChart.js   labels (03, 05)
  .claude/skills/gigradar-apply/SKILL.md       run rules (07, 12)
  docs/ARCHITECTURE.md, docs/mcp-setup.md, docs/t3-integration.md,
  docs/public-job-search.md, .pHive/CONTEXT.md

DELETE
  none

UNCHANGED (but affected)
  src/lib/apply/pay.ts                         asks still use effectiveEngagementType()
  src/scheduler/daily-apply.ts                 gets a ceiling-aware head from peekNextApplyItem()
  src/lib/store/application-stages.ts          recordUndatedApplication() stays unknown
  src/lib/trackers/reconcile.ts                records stay without a snapshot
  src/lib/apply/assess.ts                      uses the new level rule
```

## Part 5: Risk Registry

| # | Risk | Severity | Likelihood | Mitigation | Owner |
|---|---|---|---|---|---|
| 1 | Everything ships and nothing changes | high | medium | Activation in each story, readiness, re-evaluation, standing measure | tpm, all |
| 2 | Preview and claim disagree | high | medium | One position function, eight required cases | developer, plt-09 |
| 3 | Inference turns a pass into a reject, or a reject into a wrong pass | high | medium | Added profiles only; must be comparable; grid test | developer, plt-03 |
| 4 | An old client serves a run or rejects the config | high | medium | Schema first, restart, version stop in the skill | developer, plt-06, plt-07 |
| 5 | Preview output reveals a masked floor | high | certain today | Remove `rankKey` from the batch | developer, plt-07 |
| 6 | A first fill floods the queue | medium | medium | Limit, dry run, caps still decide sends | developer, plt-06 |
| 7 | A typo leads its level | medium | high | Accepted; opening the posting settles it; no ask from it | reviewer, plt-04 |
| 8 | The turn moves twice for one gig | medium | medium | Three call sites, one test per path | tester, plt-09 |
| 9 | Snapshots stay incomplete | medium | medium | Named warnings, 90% target, corrections | developer, plt-08 |
| 10 | #658 builds a second pay score | medium | medium | Comment on the issue before plt-10 starts | tpm |
| 11 | A deploy drops patches carried only by a live copy | medium | medium | Compare the deployed commit with `dev` before the first deploy | developer, plt-01 |
| 12 | A board ignores the pay filter | low | high | Build filtered URLs only after seeing the filter work | developer, plt-12 |
| 13 | The market check is read as proof | medium | medium | Names no cause; minimum of 10; "not known yet" | reviewer, plt-13 |

**Risk 1 in detail.** This is the failure the project already had: levels shipped in full
and decided nothing. Three things guard against it. Stored gigs are re-evaluated by core and
not by a person remembering to save a setting. Readiness reports the state of the whole
chain in one call, so a missing setting has a name. And the standing measure looks at what
was sent, not at what was built. If the measure falls after the epic closes, the daily
report says so.

**Risk 2 in detail.** Position is computed in one function, but five callers use it, and one
of them simulates while another commits. The equality test therefore works from outside: it
lists a batch, performs real claims on the same store, and compares keys. It does not
compare internals. If a later change adds an element to the rank key, the test still holds
or fails for the right reason. The promise is limited to one snapshot and one platform
scope, so that nobody treats a list from the morning as a contract for the afternoon.

**Risk 3 in detail.** The gate treats a rate it cannot compare as "not published" and lets
it pass. That is right for one profile chosen by type. It is wrong when we add profiles on a
guess: an hourly gig below the hourly floor would pass through a yearly contract profile
that cannot read hourly pay. So an added profile takes part only when it can compare the
posted pay, or when nothing is posted. The grid test covers both directions.

**Risk 4 in detail.** The schema is strict, so an old build refuses the whole config after
one unknown key. That is loud, which is good, but it stops the old client in the middle of
its work. The order "accept, restart, write" avoids it. The skill covers the other case, an
old build that still answers: if the batch has no `core` field, the run stops and names the
restart step.

**Risk 5 in detail.** The score adds 100 when posted pay clears a private floor, and the
batch prints it. Anyone who can read the batch can find a masked floor by comparing two
postings. The fix is to stop printing the key. A test changes a private floor and proves
that the printed fields do not change, except for the order itself.

## Part 6: Dependency Map

```mermaid
graph TD
  accTitle: Dependency Map
  accDescr: Internal and external dependencies for this plan
  P01[plt-01 dead rows] --> P02[plt-02 readiness]
  P02 --> P03[plt-03 work type]
  P03 --> P04[plt-04 check pay]
  P04 --> P05[plt-05 keep place]
  P05 --> P06[plt-06 fill]
  P06 --> P07[plt-07 first run]
  P07 --> P09[plt-09 turns]
  P09 --> P10[plt-10 pay score]
  P06 --> P11[plt-11 sources]
  P11 --> P12[plt-12 searches]
  P07 --> P12
  P08[plt-08 snapshot] --> P13[plt-13 market check]
  P11 --> P13
  P10 --> P14[plt-14 all slots]
  P12 --> P14
  P13 --> P14
  X1[#406 and #421 merged or re-applied] -.before first deploy.-> P01
  X2[#658 agrees to reuse the pay curve] -.before start.-> P10
```

There are no new libraries or services. Himalayas public search is the only outside service
whose response we read in a new way; when a card has no salary line we behave as today. No
blocking question is open.

## Part 7: Elicitation: Stress-Testing the Plan

### Why won't this work?

**1. The levels are right, but the runs go around them.**
**Failure:** scheduled runs keep applying from their own lists. **Trigger:** the run prompt
lives outside this repository and may keep its own order. **Impact:** all queue work is
wasted, as before. **Signal:** applications with no reservation on the slot's day. **Our
answer:** We cannot force an agent to read the batch. We can make it visible within a day.
The first slot has a pass condition that counts applications taken from core, and it runs at
story 7, not at the end. The standing measure keeps counting after that. If a run goes
around core, the owner sees one line about it the next morning, with the number.

**2. The first fill brings in the wrong work.**
**Failure:** the queue fills with gigs that look good to a rule and poor to a person.
**Trigger:** title words and unit guesses place a weak gig in a good level. **Impact:** a
day of applications is spent badly. **Signal:** the dry run shows a level that is much
larger than expected. **Our answer:** The fill has a small limit, and every row carries the
reason for its level, including the guess. Submit policy, caps and fit rules still apply to
every send. If one basis brings in poor work, the owner can state a type for that source,
which wins over the hourly guess. We do not think a wrong gig in the queue is worse than a
good gig outside it, because the first is seen and the second is not.

**3. The turn drifts from what the preview shows.**
**Failure:** the preview shows A, B, A, B and the run gets A, A, B. **Trigger:** one of the
three call sites advances twice, or a duplicate moves the turn. **Impact:** the owner stops
trusting the list. **Signal:** the equality test, or two gigs of one level in a row while
the other has work. **Our answer:** The turn moves only after a gig is truly handed out, and
duplicates are settled before that. Each path has its own test. If a drift still appears,
the damage is one gig in the wrong order, not a wrong send, and the next hand-out corrects
itself because the state holds only the last level.

**4. Neutral pay is the wrong neutral.**
**Failure:** unknown-pay gigs crowd out known good pay, or sink again. **Trigger:** 1.5 is a
judgment, not a measurement. **Impact:** order inside one level, never between levels.
**Signal:** the share of unposted gigs among applications differs a lot from their share
among open gigs. **Our answer:** We chose 1.5 because it satisfies both issue rules: below
pay known to be good, above pay known to be low. The value is one constant in one file. The
market check reports the unposted share, so there is a number to argue with. We would rather
start with a stated choice than with an accident, which is what zero was.

**5. Snapshots stay half empty.**
**Failure:** the ask is missing on most rows. **Trigger:** many forms never ask for pay, and
agents skip optional fields. **Impact:** the market check has nothing to compare.
**Signal:** completeness below 90% after a week. **Our answer:** "Not asked" is a real
answer and counts as complete, so agents are not pushed to invent a number. The reply to
`record_application` names each missing field while the form is still in front of the agent.
The skill tells it to fill those before moving on. If the share stays low, we look at which
caller is missing them, because the snapshot shows the channel.

### What assumptions are we making?

- **VERIFIED** The scheduler and the agents use two different hand-out paths
  (`queue.ts:591`, `apply-reservations.ts:112`).
- **VERIFIED** The 100-point floor step puts known pay above unknown pay in a level
  (`pacing.ts:417`).
- **VERIFIED** A rate that cannot be compared passes the gate (`gate.ts:331`).
- **VERIFIED** `evaluateCodeFreshness()` already knows which processes run old code
  (`code-freshness.ts:294`).
- **ASSUMED** Himalayas prints a salary line in some cards. We have no such fixture. plt-11
  captures one first. If no card carries it, the extra query still selects paid gigs, and
  the feed remains the source of figures.
- **ASSUMED** A gig's best tier is stored when the filler runs, because the filler runs
  after the scan is recorded.
- **ASSUMED** A few hundred open leveled gigs at most. A much larger store would need a
  cheaper sort.
- **RISKY** Boards accept a pay filter in the URL. If they do not, plt-12 still gives a
  reminder with a plain URL, and the agent sets the filter by hand.
- **RISKY** One slot a day finds 10 live leveled rows at the start. If a small install never
  has that many, both minimums are arguments, and the report says which one was missed.

### What's the simplest version?

**Must have:** plt-01 to plt-07. Without them no real run follows the levels. plt-08 is also
a must, because its facts cannot be recovered later. **Should have:** plt-09 and plt-10,
since the owner asked for two levels at once and for the top end to count; until then a
ceiling per level gives a rough mix. plt-14, because it keeps the result alive. **Could
cut:** plt-12 can become a note in the skill, and plt-13 can wait for more replies. We would
lose the reminder for high-pay searches and an early answer on asks against posted ranges.

### What will we wish we had thought of?

The re-evaluation rewrites levels but keeps manual ones. An owner who set many levels by
hand will see less change than expected; readiness should show how many are manual, and
plt-03 returns that count. An owner may also rename a level id. Then the stored turn no
longer matches a member, and the group starts again in config order, which is harmless. A
renamed id does break old snapshots into two groups in the market check. We accept that and
show the id.

Company caps can hide a level: if every top gig is at one employer, the level looks empty
although it has rows. The batch lists the reason for each skip, so the cause is visible. The
warning "a level gets no work" counts only rows that were eligible, so it does not cry wolf.

Two installs on one store are not supported today and are not supported here. The turn table
would still be safe, since each change is inside a write transaction.

### Where are we over-engineering?

`payAnchorHourly` serves only levels with no floor for hourly work. We keep it because the
alternative is a hidden conversion, but it is the first key to drop if review objects.
`corrections` in the snapshot could be a plain overwrite; we keep the list because a silent
change to a record of facts defeats its purpose. `payNotPostedBefore` has one use, and the
default covers most owners. The readiness tool could have been a page in the docs, but a
page cannot say which setting is missing on this install. The fill log table could be a log
line; readiness needs the last result, so it is stored.

## Part 8: Decision Points for Sign-Off

**(a) Already locked.** The grill and review resolutions in section 6 of the design
discussion; the config rule "accept, restart, write"; `dev` as base; tdd; one small pull
request per story; activation as part of done; no owner data in this repository. These are
affirmed as a group and are not asked again.

**(b) Open, each with a default in force**

1. ★ Default: unknown pay counts as 1.5 times the floor (below good pay, above low pay).
   Override for owners who want unposted gigs higher or lower.
2. ★ Default: "pay not posted" sits just before the last level (seen, but not ahead of real
   top pay). Override with `apply.payNotPostedBefore`.
3. Default: check-pay limits of 2,500 an hour, 150,000 a month and 5,000,000 a year (only
   near-certain errors). Override with `apply.payCheck`.
4. Default: a slot passes with 10 live leveled rows and 3 applications from core (enough to
   show an order). Override by argument for small installs.
5. Default: monthly pay without hours, or a yearly contract rate against an hourly level,
   also goes to "pay not posted" (it is unknown to the levels). Override by giving the
   source stated hours.

Affirm the locked group, accept the defaults, and weigh in only on the ★ items. Work starts
with the defaults either way.

## Part 9: Multi-Epic Coordination

| This epic | Other work | Shared thing | Blocking? |
|---|---|---|---|
| plt-10 | #658 five-part score | `payPart()` and its neutral value | no; comment first |
| plt-04 | #657 submit checks | the wording "pay unknown" in a decision | no |
| plt-08, plt-13 | #666 resume loop | resume id and hash, reports by resume | no; #666 reads them |
| plt-05, plt-08 | #668 fast lane | `levelPosition()`, stored posting | no |
| plt-08, plt-11 | #680 pricing | `postedRange`, pay basis, kept pay | no; #680 reads them |
| plt-07, plt-14 | #525, #526, #527 | the slot cutover | these issues close here |
