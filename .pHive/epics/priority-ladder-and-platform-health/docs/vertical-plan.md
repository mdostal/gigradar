# Vertical Plan — priority-ladder-and-platform-health

TPM, 2026-12-19. Input: `horizontal-plan.md`, `design-discussion.md` (revision 1, owner gate
passed with the stated defaults, Q1 answered), both reviews, the grill record.

The slices are the design's 0, A, B, C, D, E, plus a slice F added by the owner on 2026-12-19.
They keep those letters so every document agrees. **They run in the order 0, A, D, C, B, F, E.**
Owner values appear only as placeholders; the values live in the git-ignored
`docs/private/owner-values.md`.

**Added by owner 2026-12-19.** Four requirements arrived after the design gate. Each item they
add is marked "added by owner 2026-12-19" where it appears.

| # | Requirement | Where it lands |
|---|---|---|
| 1 | Work-together flow for each stuck application | Slice A: `a-stuck-work-together`, and a wider `a-stuck-today-block` |
| 2 | Post-blast pacing: learned platform limits, a daily target, employer caps by level | New slice F (five stories), after B |
| 3 | One day-by-day report, as an MCP App view and a read tool | Slice D: `d-daily-report`; slices B and F add its level and pacing sections |
| 4 | Full Hive lifecycle: execute, verify, ship, with grill along the way | Section 7: verify evidence, security review and grill points per story |

Requirements 1 to 3 are not in `design-discussion.md`. They have had no grill, no architect
review and no UI spec. Section 7 puts a grill and a design addendum before their stories are
written.

## 1. Slicing Strategy

```
STRATEGY:
  Total horizontal items: about 62
  Planned slices: 7 (run order 0, A, D, C, B, F, E)
  Stories: 34 (31 in this repo, 1 owner-config, 2 user-layer)
  First slice goal: the two MCP App screens that throw today render, and every later
                    screen has a place to go
  Final slice goal: the 4x/day slot runs take work in level order from core, inside each
                    platform's budget

  Slicing rationale: order by owner value, then by what is unblocked.
    0  broken screens: visible today, and every later view sits on the split
    A  stuck flags and the four ledger bugs: no dependencies, daily pain
    D  per-board health and the boards view: he wants a per-source check in T3 soon
    C  tagging and backfill: makes the chart's rows durable and adds "found on"
    B  levels and ordering: BLOCKED on the pacing PR
    F  post-blast pacing (added by owner 2026-12-19): needs levels, mostly needs the pacing PR
    E  slot cutover: needs B and F, and carries the highest operational risk
```

Three decisions differ from the design's slice contents. Each one exists so that a slice built
early still works without the slices that come after it.

1. **D ships before C and B, so its chart starts plain.** In D the chart has one bar per apply
   platform, taken from the read-time dimensions that analytics already uses
   (`application-dimensions.ts`), in a single color. This is the "no levels configured" state in
   the UI spec. C switches the rows to stored tags and adds the **Found on** toggle. B adds the
   level segments. The chart model takes all three inputs from the start, so no slice reworks it.
2. **The level badge, level filter and level-based coverage move from D to B.** They cannot work
   before levels exist. Until B, coverage uses the design's own fallback: a green gig counts as
   open coverage.
3. **The required ignore reason is one story, tool and app together.** If the tool rule ships
   first, the app's Ignore buttons fail. If the strip ships first, nothing enforces the reason.

One wiring note: the design lists `list_apply_batch` among the calls that run the stuck sweep.
That tool arrives in B, so slice A wires the other three and B adds the fourth.

Story count is above the design's estimate of 14-16. The difference is slice 0 (3), the four
carried bugs as separate stories, the UI work split per screen, and seven stories from the owner
additions. The structured outline may
merge stories. It should not merge across slices.

## 2. Vertical Slice Plan

Every slice ends with `npm test` and `npm run typecheck` passing. A slice that touches the apply
engine or `check_submit` also runs `npm run eval:apply`, which must exit 0.

---

## Step 1 — Slice 0: every registered MCP App renders

WHAT WORKS AFTER THIS STEP:
  `open_today` and `open_engagements` render in a T3 thread instead of throwing. "Open job page"
  asks the agent to open the T3 side tab and no longer reaches the desktop browser.

LAYERS TOUCHED:
  L9 MCP Apps:
    - `src/mcp/apps/ui/app.js` split into `ui/screens/*.js`; `html.ts` concatenates them in a
      fixed order; a per-screen renderer table replaces the fall-through to `renderShortlist()`
    - Today and Engagements renderers
    - `openInT3Tab(url, context)` through `app.sendMessage`, with Copy link as the second action
  L10 Tests:
    - render-coverage test over every `APP_URIS` key, plus a no-`innerHTML` check
    - `happy-dom` added as a devDependency

STORIES:
  - `s0-app-screen-split` — split `app.js` into per-screen files with a renderer table; the four working screens render exactly as before. depends_on: none
  - `s0-today-engagements-renderers` — add the Today and Engagements renderers and the render-coverage test for every `APP_URIS` key. depends_on: s0-app-screen-split
  - `s0-open-in-t3-tab-helper` — add `openInT3Tab` and move "Open job page" in Gig detail and Draft review onto it. depends_on: s0-app-screen-split

NOT YET:
  - The stuck block on Today (slice A)
  - The boards screen (slice D)
  - One-click open with no chat message (gigradar-t3-plugin epic, needs an upstream T3 change)

VERIFIED BY:
  - Render-coverage test: six apps, six fixtures, none throws
  - Existing `src/mcp/__tests__/apps.test.ts` still passes (resource and tool wiring unchanged)
  - Manual: `open_today` and `open_engagements` in a T3 thread, light and dark

COMMIT REPRESENTS: MCP Apps split per screen; Today and Engagements render; job links open in the T3 tab

---

## Step 2 — Slice A: stuck applications flagged, ledger bugs fixed

BUILDS ON: Step 1 (only the two app stories; the rest has no dependency)

WHAT WORKS AFTER THIS STEP:
  An application that hits a CAPTCHA, a sign-in wall, a test or an unanswered question shows
  first in Today and in `list_issues` within minutes. Each one has a **Work on this with me**
  button: the agent reopens that exact page in a visible T3 side tab, reloads the gig, the answers
  so far and the blocker, and pre-fills what it can. The owner clears the human part in the same
  tab. The agent then finishes the submit, records it and closes the item. Ignoring a gig
  needs a reason in both the tool and the app. A repeated `record_application` keeps the new
  confirmation and the right day. `check_submit` creates nothing and judges an unknown URL on a
  real assessment. Imported gigs get a real tier.

LAYERS TOUCHED:
  L1 Config: `apply.stuckAfterMinutes`, `notify.webhookUrl` (an `env:` reference),
    `ignoreReasons[]`
  L2 Store: `issues.dedupe_key`, `applications.submitted_precision`,
    `resolveGigForApplicationUrls()`; the stuck-item lifecycle record (added by owner 2026-12-19)
  L3 Matching: `assessGig(gig, config)` extracted from `evaluateBatch`
    (`src/lib/apply/runner.ts:288`)
  L4 Apply: `src/lib/apply/stuck.ts`; `reportBrowserApply` statuses `started` and `blocked`;
    `recordApplication` retry and precision; cap counting
  L6 Notify: `raiseIssue` `dedupeKey`, stuck-first sort, auto-resolve, webhook sink
  L7 Scheduler: 5-minute stuck sweep
  L8 Tools: `report_browser_apply`, `update_gig_status`, `bulk_update_gig_status`,
    `check_submit`, `record_application`, `import_applications`, `import_tracker_rows`,
    `import_source_snapshot`; the sweep on `get_status_summary`, `list_issues`, `open_today`
  L9 Apps: Today stuck block; inline ignore reason strip in Shortlist
  L11 Docs: `gigradar-apply` skill stuck protocol; `check_submit` annotation and docs
  L12 User layer: the two-line slot-prompt edit; the sync script passes its ignore note

STORIES:
  - `a-stuck-report-statuses` — `report_browser_apply` accepts `started` and `blocked` (reason, detail, tabUrl) and returns an `ownerAction` block; the apply skill says to leave the tab open and end the turn with a question. depends_on: none
  - `a-stuck-detector-and-issues` — pure `listStuckApplications`, `issues.dedupe_key`, stuck-first sort, auto-resolve, and the three triggers (reporting call, 5-minute cron, sweep on agent reads). depends_on: a-stuck-report-statuses
  - `a-stuck-work-together` — (added by owner 2026-12-19) per-item state `stuck → reopened → owner-cleared → submitted | abandoned`; `resume_stuck_application` marks an item reopened and returns the gig, the draft, the answers so far, the blocker, the tab URL and what answer memory can pre-fill; `set_stuck_application_state` for owner-cleared and abandoned; `blocked.reason` gains `assessment`; the apply skill gains the reopen, pre-fill, finish, record and close protocol. depends_on: a-stuck-detector-and-issues
  - `a-stuck-today-block` — stuck cards on top of Today with Copy link and Open gig; (added by owner 2026-12-19) each card has **Work on this with me**, which sends a chat message so the agent opens the tab, and a state chip. depends_on: a-stuck-detector-and-issues, a-stuck-work-together, s0-today-engagements-renderers, s0-open-in-t3-tab-helper
  - `a-notify-webhook` — optional `Config.notify.webhookUrl` sink for error-severity issues, held as an `env:` reference and resolved only in the sending process. depends_on: a-stuck-detector-and-issues
  - `a-ignore-reason-required` — reason required when status is `ignored` on both status tools, the inline reason strip (preset chips, config `ignoreReasons[]`, note) in the app, and the dead `updateGigStatusAction` deleted. depends_on: s0-app-screen-split
  - `a-record-application-evidence-precision` — three failing tests first; the retry fills empty evidence fields and never replaces known ones; `submitted_precision` with start-of-local-day storage; cap counting by local-day overlap. depends_on: none
  - `a-assess-gig-check-submit` — extract `assessGig`; `check_submit` resolves without inserting and judges an unknown URL as a transient assessed gig; only `record_application` inserts. depends_on: none
  - `a-imports-assessed` — `gigForListing`, `gigForApplicationUrls` and the three `import_*` tools run `assessGig`; a title-only import carries `assessment: "title-only"`. depends_on: a-assess-gig-check-submit

NOT YET:
  - `list_apply_batch` running the sweep (slice B adds the tool and the call)
  - A direct open with no chat message. `app.openLink` reaches the system browser in T3, so the
    button sends a message. The upstream "open in preview tab" capability is the plugin epic's.
  - Stuck cards on the boards screen (slice D reuses the same card)
  - A scheduler unit that survives a reboot (user layer). Until then the reporting call and the
    sweep on agent reads still surface stuck items.
  - A BambooHR driver; a failure there shows as a `form-tool-failure` stuck flag
  - Re-assessing imports already stored at yellow 0 (see Deferred Items)

VERIFIED BY:
  - Unit: `listStuckApplications` for each of the four sources; dedupe key; auto-resolve on a
    terminal report, a recorded application and a reasoned ignore
  - Unit: the three `record_application` regressions, red before the fix
  - Tool tests: `check_submit` leaves the gig count unchanged; `ignored` without a reason is
    refused with a clear error, on both tools; an import gets a tier from `assessGig`
  - Runner regression: a scan gives the same gate and tier output before and after the extraction
  - Render-coverage: Today with a stuck fixture and with none; Shortlist with the strip open
  - `annotations.test.ts`; `npm run eval:apply` with a recorded baseline (the `check_submit` change)
  - Secret check: the resolved webhook URL appears in no log, tool result or error
  - Unit: every lifecycle transition; an illegal one is refused; `record_application` moves an
    item to `submitted`; the resume bundle holds no resolved secret
  - Tool test: the submit after a cleared item still asks `check_submit`
  - Manual: one stuck CAPTCHA flow end to end in a T3 tab: button, tab reopened, pre-fill, owner
    clears, agent submits, item closed

COMMIT REPRESENTS: Stuck applications raised as top-ranked flags; ignore needs a reason; record_application, check_submit and import scoring fixed

---

## Step 3 — Slice D: per-board health and the boards view

BUILDS ON: Steps 1 and 2

WHAT WORKS AFTER THIS STEP:
  `open_board_health` shows, in a T3 thread, the stuck list, one light per board with its cause,
  and a bar per apply platform. `get_board_health` gives an agent the same data.
  `open_daily_report` and `get_daily_report` show one day at a time: applied by platform, limits
  hit or remaining, employer caps applied, stuck items, the per-board check, and replies,
  interviews and rejections. No light turns green on a guess: a signed-in board needs an attested T3-tab visit, and a source that cannot say
  it read every page never reads "fully worked".

LAYERS TOUCHED:
  L2 Store: `source_runs` table and `src/lib/store/source-runs.ts`; storage for attested visits
  L5 Metrics: `platformLevelChartModel()` in `src/lib/metrics/`, fed by read-time dimensions
  L6 Health: `getBoardHealth(day)` in `src/lib/status/board-health.ts`; the light rules
  L7 Scheduler and runner: write a `source_runs` row for scheduled scans and for `run_scan`
  L8 Tools: `get_board_health`, `open_board_health`, `record_board_worked`
  L9 Apps: `boards` screen (`ui://gigradar/boards.html`) with stuck cards, lights table and chart
  L11 Docs: `t3/gigradar-plugin.json` `apps`, `docs/mcp-setup.md`, `docs/t3-integration.md`

STORIES:
  - `d-source-runs` — `source_runs` table and store, written by the runner for scheduled scans and `run_scan`, with `complete` as 1, 0 or NULL. depends_on: none
  - `d-board-health-model` — pure `getBoardHealth(day)` with every light state and the coverage rule, plus `record_board_worked` (evidence required) and read-only `get_board_health`. depends_on: d-source-runs, a-stuck-detector-and-issues
  - `d-boards-app-stuck-lights` — `open_board_health` and the `boards` screen with stuck cards and the lights table (glyph plus word, cause line, 7-day strip); manifest and docs. depends_on: d-board-health-model, a-stuck-today-block
  - `d-platform-chart` — `platformLevelChartModel` and the horizontal bar chart by apply platform, built with `createElementNS`, with Unknown last and a hidden data table. depends_on: d-boards-app-stuck-lights
  - `d-daily-report` — (added by owner 2026-12-19) pure `getDailyReport(day)` composed from the board-health, chart and stuck models and the existing application stages; read-only `get_daily_report` and `open_daily_report` with a `daily-report` screen that steps day by day. Limits and employer caps show what dev already knows (configured limits, rate-limited holds, existing cap holds). depends_on: d-board-health-model, d-platform-chart, a-stuck-work-together

NOT YET:
  - Level segments in the chart, the level badge and filter (slice B). The chart shows one color
    and the note that levels are not set.
  - The **Found on** toggle and the found-by-applied table (slice C)
  - Coverage by level (slice B). Until then a green gig counts as open coverage.
  - Green for fractionalfinders and clean Fractionus rates (board-adapter-fixes). Those boards
    read partial, which is honest.
  - The text table on `/` (see Deferred Items)
  - In the daily report: the split by level (slice B), and learned limits with their evidence,
    target progress and level-ranked employer holds (slice F)

VERIFIED BY:
  - Unit: `getDailyReport` for a day with data, an empty day and a past day; its numbers equal
    the board-health and chart models for the same day
  - Unit: `getBoardHealth` for worked, partial, not worked, not yet today and no data; a signed-in
    board with headless `ok` and no attested visit is not green; `complete = NULL` is never
    "fully worked"; `complete = 0` is partial
  - Unit: `platformLevelChartModel` with no levels, with a multi-platform application, with unknown
  - Runner test: one `source_runs` row per source per scan, for both callers
  - Render-coverage: `boards` and `daily-report` with a full fixture and with an empty one;
    no-`innerHTML` check
  - `annotations.test.ts` and the plugin-manifest test for the five tools
  - Manual: `open_board_health` in a T3 thread, light and dark, default and phone width;
    screenshot attached to the PR

COMMIT REPRESENTS: Per-source run history, honest per-board lights, the boards MCP App and the daily report

---

## Step 4 — Slice C: board tagging and backfill

BUILDS ON: Step 3 (only for the chart story; the rest has no dependency)

WHAT WORKS AFTER THIS STEP:
  Each new application stores where it was found and where it was sent. History is filled by a
  dry-run-first tool that reports counts by provenance. The chart reads stored tags and can switch
  between **Applied on** and **Found on**.

LAYERS TOUCHED:
  L1 Config: `platformAliases`
  L2 Store: `applications.discovery_board`, `apply_platforms`, `tags_provenance`
  L5 Registry: `PlatformDescriptor.aliases` and `hosts`; pure `deriveApplicationTags`
  L8 Tools: `record_application` and `import_applications` set tags;
    `backfill_application_tags({dryRun = true})`
  L9 Apps: chart toggle, the collapsed found-by-applied table, the "recorded before tagging"
    footnote

STORIES:
  - `c-platform-aliases-and-tag-columns` — registry aliases and hosts, `Config.platformAliases`, the three columns, pure `deriveApplicationTags`, and both write paths setting them. depends_on: none
  - `c-backfill-application-tags` — write tool, idempotent, dry run by default, fills empty columns only, returns counts by provenance. depends_on: c-platform-aliases-and-tag-columns
  - `c-chart-found-on` — chart rows from stored tags, the Applied on / Found on toggle, the found-by-applied table. depends_on: c-platform-aliases-and-tag-columns, d-platform-chart

NOT YET:
  - Accurate discovery boards for old history; they stay `unknown` by design
  - Level segments (slice B)

VERIFIED BY:
  - Unit: `deriveApplicationTags` over anonymized fixtures of every live channel shape (`>`, `/`,
    `tracker:` prefix, case variants, host versus id, synthetic sources)
  - Tool test: dry run writes nothing; a second real run changes nothing; a recorded value is
    never overwritten
  - Regression: `get_analytics_scoreboard` and `get_apply_tally` return the same numbers as before
  - Render-coverage: `boards` with tagged fixtures in both toggle positions
  - Manual: dry run against the live store through MCP, counts read by the owner before the real run

COMMIT REPRESENTS: Applications tagged with discovery board and apply platforms; history backfilled; chart can group by either

---

## Step 5 — Slice B: priority levels and ordering — BLOCKED on the pacing PR

BUILDS ON: Steps 2 and 3
BLOCKED ON: the pacing/ranking PR landing on dev (dispatcher). Not started until it does.

WHAT WORKS AFTER THIS STEP:
  The owner defines P1..Pn in config. Every gig carries a level and a reason with no numbers in
  it. The core drain and `list_apply_batch` take work in level order inside each platform's
  budget, and skip an item that cannot be sent now. With no levels configured, ordering is
  identical to today.

LAYERS TOUCHED:
  L1 Config: `apply.priorityLevels`, `apply.unleveled`, per-source `assumeEngagementType`;
    redaction of `rate.atLeast`
  L2 Store: `gigs.priority_level`, `priority_reasons`; `peekNextApplyItem()`
  L3 Matching: `assignPriorityLevel` (`src/lib/matching/priority-level.ts`), `bandPoint`
    (`src/lib/apply/pay.ts`); the runner computes and recomputes levels
  L4 Apply: `rankKey` on `ClaimApplyItemInput` (`src/lib/store/apply-queue.ts:235`), built in
    `src/lib/apply/queue.ts`; sendability filtered before the sort; prune exemption
  L6 Health: coverage predicate reads the level
  L7 Scheduler: interleaved `runDailyApply`
  L8 Tools: `list_apply_batch`; `list_apply_queue` description; config tools
  L9 Apps: level badge and filter in Shortlist and Gig detail; chart segments on an accent ramp
  L11 Docs: `.pHive/CONTEXT.md` glossary; ARCHITECTURE sections
  L12 Owner config: levels, the gate floor, the LinkedIn assumption

STORIES:
  - `b-levels-config-and-evaluator` — `priorityLevels` schema, `apply.unleveled`, `assumeEngagementType`, `bandPoint`, pure `assignPriorityLevel`, and `rate.atLeast` redacted in `get_config` and `propose_config_edit`. depends_on: pacing-pr
  - `b-level-persistence` — `gigs.priority_level` and reasons computed in the runner, recomputed on config save, manual override kept, title-only imports left unleveled. depends_on: b-levels-config-and-evaluator, a-imports-assessed
  - `b-rank-key-and-apply-batch` — `rankKey` ordering with sendability filtered first, and read-only `list_apply_batch` (which also runs the stuck sweep). depends_on: b-level-persistence, a-stuck-detector-and-issues, pacing-pr
  - `b-pacing-touch-points` — the prune keeps out-of-band items that hold a level, `runDailyApply` interleaves across platforms with `peekNextApplyItem`, and the `list_apply_queue` description is corrected. depends_on: b-rank-key-and-apply-batch, pacing-pr
  - `b-level-ui` — level badge and filter in Shortlist and Gig detail, level segments in the chart and in the daily report, coverage by level, "no level" broken out by cause. depends_on: b-level-persistence, d-platform-chart, d-daily-report
  - `b-owner-level-config` — owner config through `propose_config_edit`: the levels, the full-time gate floor lowered to the owner's P4 floor (Q1), and `assumeEngagementType: full-time` on the LinkedIn source (Q3 default). No core code. Values come from the private file. depends_on: b-level-persistence, b-rank-key-and-apply-batch

NOT YET:
  - The slot runs using any of this (slice E). Until then only the core drain and agents that
    call `list_apply_batch` see level order.
  - Changes to rank buckets or to the four existing pay helpers

VERIFIED BY:
  - Unit: `assignPriorityLevel` for units, compare point, unbanded, the source assumption, first
    match, and reasons with no numbers; `bandPoint` for both ends, min only, max only
  - Unit: `rankKey` compare; absent key gives today's order exactly; an unsendable item is
    skipped, never waited on; unleveled items drain last
  - Scheduler test: the interleave never exceeds a platform's budget and picks the best key
    across platforms
  - Tool tests: `list_apply_batch` reserves nothing; `get_config` shows no `rate.atLeast`
  - Privacy test: persisted reasons and app payloads contain labels only
  - `npm run eval:apply` against the baseline recorded in slice A
  - Manual: after `b-owner-level-config`, the owner reads the "no level" share and the P4 count on
    the boards chart before slice E starts

COMMIT REPRESENTS: Owner-defined priority levels; the apply queue and the daily drain take work in level order

Fallback if the pacing PR slips or lands reshaped: the first three stories and `b-level-ui` can
ship with `DRAIN_ORDER` as the score term. `b-pacing-touch-points` still waits. This is the
design's fallback, and taking it is the dispatcher's call, because the first three stories edit
files that are dirty in the pacing tree.

---

## Step 6 — Slice F: post-blast pacing — added by owner 2026-12-19

BUILDS ON: Step 5
BLOCKED ON: the pacing PR for two stories, and on slice B for two more.
`f-platform-limits-ledger` is not blocked and can be pulled forward to run beside slice D.

WHAT WORKS AFTER THIS STEP:
  The daily runs send a set number of applications a day, highest level first, instead of
  volume. Each platform's daily limit is recorded when it is found and when it is hit, with the
  notice text and the reset time, and the budget follows it. No employer gets more than its cap,
  open at once or in a rolling window; the most valuable role there goes first, and the rest are
  held or skipped with a reason the owner can read.

LAYERS TOUCHED:
  L1 Config: a per-day target under `apply.pacing`; a default employer cap for any employer
    (open at once and rolling window). `apply.rateLimits` keeps its shape as the owner's override.
  L2 Store: platform limit observations (platform, value, kind, found_at, evidence, reset_at)
  L4 Apply: effective platform budget from the latest observation; hold until the reset time;
    the daily target in the drain; sibling ranking by level then fit in
    `src/lib/apply/company-slots.ts`; reasons on held siblings
  L8 Tools: `report_browser_apply` rate-limited fields; `record_platform_limit`;
    `list_apply_batch` and `get_apply_overview` show limits, target progress and employer holds
  L9 Apps and L6: the daily report's limits, target and employer-cap sections

STORIES:
  - `f-platform-limits-ledger` — limit observations stored as they are discovered and as they are hit: value, when found, the notice text as evidence, the reset time; `report_browser_apply status: rate-limited` accepts them; `record_platform_limit` for a limit found before it is hit; readable by agents. No enforcement change. depends_on: a-stuck-report-statuses
  - `f-platform-limits-enforced` — the platform budget reads the latest observation, and a hit closes the platform until its reset time. depends_on: f-platform-limits-ledger, pacing-pr
  - `f-daily-target` — a per-day target in config; the drain and `list_apply_batch` fill it in level order and stop. Absent target is today's behavior. depends_on: b-rank-key-and-apply-batch, pacing-pr
  - `f-employer-caps-by-level` — a default cap for any employer (open at once and rolling window), siblings ranked by priority level then fit, and a reason on every held or skipped sibling. Extends the caps and role locking already on dev. depends_on: b-level-persistence
  - `f-daily-report-pacing` — the daily report shows learned limits with evidence and reset time, target progress, and employer caps applied with reasons. depends_on: d-daily-report, f-platform-limits-ledger, f-daily-target, f-employer-caps-by-level

NOT YET:
  - Guessing a limit that no notice has stated. An unknown limit stays unknown.
  - Any change to the submit policy. The target and the caps choose what is tried; every send
    still goes through `evaluateAutoFire()` and `attemptSubmit()`.

VERIFIED BY:
  - Unit: an observation is stored with its evidence; the effective budget is correct with only
    config, only an observation, and both; a hit holds until the reset time and no longer
  - Unit: the target stops the drain; the items sent are the highest levels available; with no
    target the order and count match slice B
  - Unit: at one employer the higher-level role is locked and the sibling waits with a reason;
    owner pins still win; open-at-once and rolling-window caps both hold
  - Render-coverage: `daily-report` with limit, target and cap fixtures; notice text reaches the
    page only through `textContent`
  - `npm run eval:apply` against the slice B result
  - Manual: one day of the core drain read against the daily report by the owner

COMMIT REPRESENTS: Learned platform limits, a daily target and level-ranked employer caps

Open point for the architect: whether the daily target is a new pacing number or the existing
submit-policy daily cap seen from the other side, and whether a learned limit can raise a budget
above the owner's configured one or only lower it. This plan assumes a separate target, and that
the lower of the two limits wins.

---

## Step 7 — Slice E: slot-run cutover

BUILDS ON: Steps 5 and 6

WHAT WORKS AFTER THIS STEP:
  The 4x/day slot runs ask core for their next items, apply in level order inside each platform's
  budget, and report `started` and `blocked`. The prompts hold no ordering rules and no floors.

LAYERS TOUCHED:
  L11 Docs and skills: `.claude/skills/gigradar-apply`, `docs/ARCHITECTURE.md`,
    `docs/t3-integration.md`, `docs/mcp-setup.md`
  L12 User layer: rewritten prompts and watchdogs, the queue-file import into `apply_queue`,
    floors removed from the prompts, a persistent scheduler unit

STORIES:
  - `e-apply-skill-and-docs` — the apply skill works from `list_apply_batch` with the `started` and `blocked` protocol, the daily target and the limit reporting; final pass over ARCHITECTURE, t3-integration and mcp-setup. depends_on: b-rank-key-and-apply-batch, a-stuck-report-statuses, f-daily-target
  - `e-parallel-run` — (user layer) the new prompt calls only `list_apply_batch` and posts its would-apply list while the old prompt still sends; the owner compares the two. depends_on: e-apply-skill-and-docs, b-owner-level-config, f-daily-target, f-employer-caps-by-level, f-platform-limits-enforced
  - `e-slot-cutover` — (user layer) import the queue file, switch the prompts and watchdogs, remove the hardcoded floors, make the scheduler unit persistent, and retire the interim board-check script once the daily report covers it. depends_on: e-parallel-run

NOT YET:
  - Claiming through `t3_apply_start` and the core LinkedIn driver. That switch waits for the
    driver's first live proof. Until then the interim is the script plus `started`,
    `check_submit` and `record_application`.

VERIFIED BY:
  - `npm test`, `npm run typecheck` (the skill and docs change no code paths)
  - Manual gate: one read-only parallel slot run; the would-apply list is in level order and
    inside each budget. The owner approves the switch.
  - Manual: the first live slot after the switch, watched, with the boards view open
  - Rollback: the old prompts are kept until one full day of slots has run clean

COMMIT REPRESENTS: Apply skill and docs describe level-order batches; slot runs cut over to core ordering

The two user-layer stories are tracked in the owner's internal tools repo. They are listed here
because they are the reason the epic exists and because `e-parallel-run` is a gate.

## 3. Overlay Diagram

```mermaid
graph TD
accTitle: Overlay Diagram
accDescr: The seven vertical slices in run order, the stories in each, and the pacing PR that blocks slice B and part of slice F
  subgraph S0[Step 1 - Slice 0 apps prerequisite]
    s0-app-screen-split --> s0-today-engagements-renderers
    s0-app-screen-split --> s0-open-in-t3-tab-helper
  end
  subgraph SA[Step 2 - Slice A stuck flags and ledger]
    a-stuck-report-statuses --> a-stuck-detector-and-issues
    a-stuck-detector-and-issues --> a-stuck-work-together
    a-stuck-work-together --> a-stuck-today-block
    a-stuck-detector-and-issues --> a-notify-webhook
    a-ignore-reason-required
    a-record-application-evidence-precision
    a-assess-gig-check-submit --> a-imports-assessed
  end
  subgraph SD[Step 3 - Slice D health and boards view]
    d-source-runs --> d-board-health-model
    d-board-health-model --> d-boards-app-stuck-lights
    d-boards-app-stuck-lights --> d-platform-chart
    d-platform-chart --> d-daily-report
  end
  subgraph SC[Step 4 - Slice C tagging]
    c-platform-aliases-and-tag-columns --> c-backfill-application-tags
    c-platform-aliases-and-tag-columns --> c-chart-found-on
  end
  subgraph SB[Step 5 - Slice B levels and ordering - BLOCKED]
    b-levels-config-and-evaluator --> b-level-persistence
    b-level-persistence --> b-rank-key-and-apply-batch
    b-rank-key-and-apply-batch --> b-pacing-touch-points
    b-level-persistence --> b-level-ui
    b-rank-key-and-apply-batch --> b-owner-level-config
  end
  subgraph SF[Step 6 - Slice F post-blast pacing - added by owner]
    f-platform-limits-ledger --> f-platform-limits-enforced
    f-platform-limits-ledger --> f-daily-report-pacing
    f-daily-target --> f-daily-report-pacing
    f-employer-caps-by-level --> f-daily-report-pacing
  end
  subgraph SE[Step 7 - Slice E cutover]
    e-apply-skill-and-docs --> e-parallel-run
    e-parallel-run --> e-slot-cutover
  end
  pacing-pr[pacing-pr - external, not on dev] ==> b-levels-config-and-evaluator
  pacing-pr ==> b-rank-key-and-apply-batch
  pacing-pr ==> b-pacing-touch-points
  s0-today-engagements-renderers --> a-stuck-today-block
  s0-open-in-t3-tab-helper --> a-stuck-today-block
  s0-app-screen-split --> a-ignore-reason-required
  a-stuck-detector-and-issues --> d-board-health-model
  a-stuck-today-block --> d-boards-app-stuck-lights
  d-platform-chart --> c-chart-found-on
  a-imports-assessed --> b-level-persistence
  a-stuck-detector-and-issues --> b-rank-key-and-apply-batch
  d-platform-chart --> b-level-ui
  b-rank-key-and-apply-batch --> e-apply-skill-and-docs
  a-stuck-report-statuses --> e-apply-skill-and-docs
  b-owner-level-config --> e-parallel-run
  a-stuck-work-together --> d-daily-report
  d-daily-report --> b-level-ui
  d-daily-report --> f-daily-report-pacing
  a-stuck-report-statuses --> f-platform-limits-ledger
  b-rank-key-and-apply-batch --> f-daily-target
  b-level-persistence --> f-employer-caps-by-level
  pacing-pr ==> f-platform-limits-enforced
  pacing-pr ==> f-daily-target
  f-daily-target --> e-apply-skill-and-docs
  f-daily-target --> e-parallel-run
  f-employer-caps-by-level --> e-parallel-run
  f-platform-limits-enforced --> e-parallel-run
```

```
VERTICAL SLICE OVERLAY (columns in run order; F = added by owner 2026-12-19)
──────────────────────────────────────────────────────────────────────────────────────────────────────────────
           │ 1: Slice 0 │ 2: Slice A     │ 3: Slice D     │ 4: Slice C  │ 5: Slice B*   │ 6: Slice F*   │ 7: Slice E
           │ apps render│ stuck + ledger │ health + views │ tagging     │ levels + order│ pacing        │ cutover
───────────┼────────────┼────────────────┼────────────────┼─────────────┼───────────────┼───────────────┼──────────
L9 Apps    │ split, 2   │ today stuck    │ boards screen, │ Found-on    │ badge, filter,│ report: limits│
           │ renderers, │ block, work-   │ daily-report   │ toggle,     │ segments in   │ target, caps  │
           │ T3-tab open│ together button│ screen         │ cross table │ chart + report│               │
           │            │ ignore strip   │                │             │               │               │
L8 Tools   │            │ report statuses│ board health x3│ backfill,   │ list_apply_   │ limit fields, │
           │            │ resume / state,│ daily report x2│ tag fields  │ batch, config │ record_       │
           │            │ reason required│                │             │ redaction     │ platform_limit│
           │            │ check_submit,  │                │             │               │               │
           │            │ imports        │                │             │               │               │
L7 Sched.  │            │ 5-minute sweep │ source_runs    │             │ interleaved   │ target in the │
           │            │                │ write          │             │ drain         │ drain         │
L6 Health  │            │ dedupeKey, sort│ getBoardHealth,│             │ coverage by   │ report pacing │
           │            │ webhook        │ getDailyReport │             │ level         │ sections      │
L5 Registry│            │                │ chart model    │ aliases,    │ chart by level│               │
           │            │                │                │ deriveTags  │               │               │
L4 Apply   │            │ stuck.ts,      │                │             │ rankKey, prune│ budget, reset,│
           │            │ resume bundle, │                │             │ exemption     │ sibling rank  │
           │            │ record fixes   │                │             │               │ by level      │
L3 Matching│            │ assessGig      │                │             │ evaluator,    │               │
           │            │                │                │             │ bandPoint     │               │
L2 Store   │            │ dedupe_key,    │ source_runs,   │ 3 applica-  │ gigs.priority │ limit         │
           │            │ precision,     │ attested visits│ tion columns│ _*, peek      │ observations  │
           │            │ stuck lifecycle│                │             │               │               │
L1 Config  │            │ stuck window,  │                │ aliases     │ levels,       │ daily target, │
           │            │ notify, presets│                │             │ unleveled     │ default cap   │
L10 Tests  │ render     │ failing-first, │ light states,  │ channel     │ evaluator,    │ budget, target│ parallel
           │ coverage   │ eval baseline  │ report = models│ fixtures    │ eval rerun    │ sibling rank  │ run
L11 Docs   │            │ skill: stuck + │ manifest,      │             │ glossary,     │               │ skill,
           │            │ work-together  │ mcp-setup      │             │ ARCHITECTURE  │               │ doc sweep
L12 User   │            │ 2-line prompt  │                │             │ owner config  │ owner target  │ prompts,
           │            │ edit           │                │             │               │ and cap values│ import
──────────────────────────────────────────────────────────────────────────────────────────────────────────────
* blocked on the pacing PR (in F: two stories directly, two more through slice B).
Each column is a commit-worthy, working state.
```

**Critical path:**

```
pacing-pr (external)
  -> b-levels-config-and-evaluator -> b-level-persistence -> b-rank-key-and-apply-batch
  -> f-daily-target -> e-apply-skill-and-docs -> e-parallel-run -> e-slot-cutover
```

The pacing PR sets the end date. Steps 1 to 4 and `f-platform-limits-ledger` (21 of the 31
in-repo stories) do not wait for it. Their own longest chain is:

```
a-stuck-report-statuses -> a-stuck-detector-and-issues -> a-stuck-work-together
  -> a-stuck-today-block -> d-boards-app-stuck-lights -> d-platform-chart -> d-daily-report
with s0-app-screen-split -> s0-today-engagements-renderers joining at a-stuck-today-block
and d-source-runs -> d-board-health-model joining at d-boards-app-stuck-lights
```

Parallel lanes once `s0-app-screen-split` is in: the app lane (0, then the app stories of A and
D), the ledger lane (`a-record-application-evidence-precision`, `a-assess-gig-check-submit`,
`a-imports-assessed`), and the store lane (`d-source-runs`,
`c-platform-aliases-and-tag-columns`). The ledger and store lanes can start on day one.

## 4. Deferred Items

```
DEFERRED (not in this slice plan):
  - Text table of board health on the offline `/` page. The design allows it; nobody asked for
    it; the T3 view is the surface he uses.
  - Re-assessing import gigs already stored at yellow 0. Slice A fixes new imports. Whether old
    rows are re-run on the next config save or by a one-off pass is not decided. For the
    architect at the collaborative review.
  - One-click "Open in T3 tab" with no chat message: gigradar-t3-plugin epic (upstream T3 change).
  - Claiming through `t3_apply_start` and the core LinkedIn driver: after the driver's first
    live proof.
  - A `/boards` Next route: rejected. A later story only if #471 still needs a route after the
    re-point.
  - Rank bucket changes; the four existing pay helpers.

OTHER EPICS (chartered in the design, each with its own /plan run):
  - board-adapter-fixes: fractionalfinders pagination, Fractionus placeholder rates,
    braintrust `roleIds: "all"`, Axial `postedBy`, the BambooHR driver, the CLI data-home preamble
  - adjacent-role-fit, reverse-offer-outreach, gigradar-t3-plugin

RATIONALE: none of these blocks a slice. Where one would have (partial sources, a missing
driver, the plugin host capability), this plan shows the honest interim state instead: a
partial light, a stuck flag, a chat-message open.
```

## 5. Risk by Slice

```
RISK PER SLICE:
  Step 1 (0): Low — a mechanical split. Dominant risk: concatenation order changes a screen
              that works today. The render-coverage test covers all six.
  Step 2 (A): Medium — the widest slice (9 stories) and it edits files that are dirty in the
              pacing tree (store/applications.ts, mcp/tools/apply.ts, scheduler/index.ts,
              types.ts, config/schema.ts). Dominant risk: a rebase collision with the pacing
              PR. Second: stuck noise on a slow human-in-the-loop apply; the window is config.
  Step 3 (D): Medium — the first hand-built SVG in the sandboxed app, and light rules where a
              wrong green is the failure that matters. Dominant risk: a signed-in board
              reading green without an attested visit. One unit test per rule.
  Step 4 (C): Low to medium — a backfill over messy history. Dominant risk: a wrong
              derivation written as fact. Mitigated by dry run first, empty columns only,
              provenance on every row.
  Step 5 (B): High — blocked on outside code, and it changes what is sent first. With the gate
              floor lowered (Q1), more full-time roles are drafted and sent than today.
              Dominant risk: the pacing PR lands late or reshaped. Second: placement by
              inference; reasons, overrides and the "no level" breakdown keep it explainable.
  Step 6 (F): Medium to high — added by owner 2026-12-19, with no design section behind it.
              Dominant risk: two limits disagree (config and learned) and the budget picks
              the wrong one. Second: employer ranking by level changes which role is locked
              at employers that already have locks.
  Step 7 (E): High — the prompts have no tests and the main lane runs through them. Dominant
              risk: the cutover stops applications. Mitigated by the read-only parallel run,
              `unleveled: drain-last`, and keeping the old prompts for a day.
```

Cross-slice risks:

- **The owner additions skipped the design gate.** The work-together flow stores a state per
  stuck item, while design decision V5 says a stuck item is a derived view with no state. This
  plan keeps detection derived and stores only the working state. The architect should confirm
  that reading before `a-stuck-work-together` is written.
- **Three views now overlap.** Today, Boards and the daily report all show stuck items and board
  status. They read the same models, so the numbers cannot differ, but the UI designer should say
  whether the daily report is a separate screen or the boards screen with day navigation.

- **Privacy.** Stories filed publicly use placeholders. Three tests guard the code: level
  reasons carry no numbers, `rate.atLeast` is redacted, and the resolved webhook URL is never
  logged.
- **The design text and Q1 disagree in two places.** Section 4 ("P4 waits") and grill row U1
  still say the gate floor is unchanged. Section 6 Q1 says it is lowered in slice B. This plan
  follows Q1. The design should be corrected so that story authors do not read the old default.
- **Submit policy.** No story changes `evaluateAutoFire()`, `attemptSubmit()`, the kill switch,
  the caps, the dry run or the audit log. Ordering picks what is tried next and nothing else.
  The gate floor edit is the owner's own config.

## 6. Moldability Notes

- **C and D can swap, or run side by side.** Only `c-chart-found-on` needs D's chart. If the
  store lane has a free hand, `c-platform-aliases-and-tag-columns` can start on day one.
- **A splits cleanly in two.** The stuck stories and the ledger stories share nothing. With the
  work-together story the slice has nine stories, so ship "A-stuck" and "A-ledger" as separate
  PRs, in either order.
- **`d-platform-chart` can slide to after C** if the lights are wanted sooner. Stuck cards and
  lights are a complete view without it.
- **B has a fallback, described in Step 5.** If the pacing PR is more than a few days out, the
  dispatcher can start the first three stories and `b-level-ui` against `DRAIN_ORDER`.
- **F can be split by blocker.** `f-platform-limits-ledger` has no outside dependency and can run
  beside slice D, so the first daily report already shows real limit notices.
  `f-employer-caps-by-level` needs only levels. The other two wait for the pacing PR.
- **`d-daily-report` and the boards screen can merge** if the UI designer prefers one screen
  with day navigation. The read model and both tools stay as planned.
- **E must stay last, and `e-parallel-run` must stay a gate.** Nothing else in the plan is fixed
  in the same way.
- **Can be dropped if scope shrinks:** `a-notify-webhook` (two other paths still reach the
  owner), the 7-day strip in the lights table, the found-by-applied table.
- **May need a new story:** re-assessment of old imports; a `source_runs` `complete` signal for
  a source inside this epic if the owner wants one board green before board-adapter-fixes lands.
- **If the pacing PR lands first,** slice A rebases onto it and nothing else changes. If slice A
  lands first, the pacing PR owner rebases. Either way the dispatcher should tell both sides
  which one goes first.

## 7. Lifecycle: verify evidence, security review and grill points

Added by owner 2026-12-19. The epic runs the full Hive lifecycle: plan (this document), execute,
verify and ship, with the grill used along the way.

**Verify evidence.** Every story passes `npm test` and `npm run typecheck`. The stories marked
"yes" also need a `hive:verify` pass that records claim-by-claim evidence, because they make a
claim that a green test run alone does not show: a fallback, a "never", or a manual check.

**Security review.** Mapped from the escalations recorded in
`.pHive/cycle-state/priority-ladder-and-platform-health.yaml`. Plan-audit runs before execution
starts on the story. Impl-audit is a reviewer attached to the story while it is built. Rows for
the owner additions are this plan's proposal; the recorded escalations predate them.

| Story | Verify evidence | Security review | Other |
|---|---|---|---|
| s0-app-screen-split | no | — | |
| s0-today-engagements-renderers | yes: both screens render in T3, screenshots | — | |
| s0-open-in-t3-tab-helper | yes: no path reaches the system browser | — | |
| a-stuck-report-statuses | yes: the tab stays open; the turn ends with a question | plan-audit | |
| a-stuck-detector-and-issues | yes: all three triggers; latency; auto-resolve | plan-audit | |
| a-stuck-work-together | yes: full flow end to end; submit still asks `check_submit` | plan-audit, impl-audit | grill first |
| a-stuck-today-block | yes: T3 screenshots, both themes | impl-audit | |
| a-notify-webhook | yes: the resolved URL appears nowhere | plan-audit, impl-audit | |
| a-ignore-reason-required | yes: refused without a reason on both tools and in the app | — | |
| a-record-application-evidence-precision | yes: three tests red first, then green | — | |
| a-assess-gig-check-submit | yes: no insert; scan output unchanged; `eval:apply` baseline | plan-audit | |
| a-imports-assessed | yes: an import lands with a real tier | — | |
| d-source-runs | no | — | |
| d-board-health-model | yes: no green without evidence, per rule | — | |
| d-boards-app-stuck-lights | yes: T3 screenshots, two widths, two themes | impl-audit | |
| d-platform-chart | yes: no `innerHTML`; hidden table matches the bars | impl-audit | |
| d-daily-report | yes: numbers equal the source models | impl-audit | grill first |
| c-platform-aliases-and-tag-columns | no | — | |
| c-backfill-application-tags | yes: dry-run counts; second run is a no-op | — | |
| c-chart-found-on | no | impl-audit | |
| b-levels-config-and-evaluator | yes: no numbers in reasons; redaction | plan-audit (owner values) | grill after the pacing PR lands |
| b-level-persistence | yes: manual override survives a rescan | — | |
| b-rank-key-and-apply-batch | yes: absent key is identical; `eval:apply` | — | performance audit |
| b-pacing-touch-points | yes: budgets never exceeded | — | performance audit |
| b-level-ui | no | impl-audit | |
| b-owner-level-config | yes: the owner reads the result on the chart | plan-audit (owner values stay private) | |
| f-platform-limits-ledger | yes: evidence stored as given | impl-audit (third-party text) | grill first |
| f-platform-limits-enforced | yes: hold ends at the reset time | — | |
| f-daily-target | yes: absent target is identical to slice B | — | |
| f-employer-caps-by-level | yes: owner pins still win; both caps hold | — | performance audit |
| f-daily-report-pacing | no | impl-audit | |
| e-apply-skill-and-docs | no | — | |
| e-parallel-run | yes: the would-apply list, approved by the owner | — | gate |
| e-slot-cutover | yes: the first live slot, watched | — | gate |

The planning documents themselves are also under the recorded plan-audit (owner data in a tracked
folder). Both plans were scanned for owner numbers, names and state paths before hand-off.

**Grill points.**

1. **Before any story from the owner additions is written:** a short grill on requirements 1 to
   3 and a design addendum. Questions already visible: V5 against a per-item state; which limit
   wins; target against the submit-policy cap; one screen or two for the daily report.
2. **When the pacing PR lands:** a grill on slice B and slice F against what actually merged,
   since the plan was written against a work in progress.
3. **Before `e-parallel-run`:** a grill on the cutover, with the owner's level, target and cap
   config in place.

**Ship.** One ship per slice, in run order. Slices 0, A, D and C can each ship as they finish.
B and F ship after the pacing PR. E ships last, after its two manual gates.
