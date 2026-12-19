# Horizontal Plan — priority-ladder-and-platform-health

TPM, 2026-12-19. Input: `design-discussion.md` (revision 1, owner gate passed, Q1 answered),
`research-brief.md`, `grill-record.md`, `review-architect.md`, `review-ui-designer.md`.

This is the breadth map: what each layer needs in total. It sets no order. `vertical-plan.md`
cuts it into slices. This folder is tracked in a public repo, so owner values appear only as
placeholders ("the owner's P4 floor", `<state-dir>`); the values live in the git-ignored
`docs/private/owner-values.md`.

Three owner requirements arrived on 2026-12-19 after the design gate: a work-together flow for
stuck applications, post-blast pacing (learned platform limits, a daily target, employer caps by
level) and a day-by-day report. They are mapped in section 2a and marked "added by owner
2026-12-19". They are not in `design-discussion.md` and have not been through the grill or the
architect and UI reviews.

Paths were checked against this worktree at `8891b96c` (origin/dev). The pacing work in progress
(WIP) is not on dev; where a requirement needs it, the line says so.

## 1. Layer Inventory

| # | Layer | Today | Effect of this epic |
|---|---|---|---|
| L1 | Config and types (`src/lib/types.ts`, `src/lib/config/schema.ts`) | `Config.apply` has no levels; no notify sink; no ignore presets | New optional keys only. Every owner number stays here. |
| L2 | Store and schema (`src/lib/store/`) | `issues` dedupes on `(source, title)`; no per-source run history; `applications.channel` is the only tag | Additive columns on four tables, one new table, one backfill. |
| L3 | Matching (`src/lib/matching/`, `src/lib/apply/runner.ts`) | Gate and tier run only inside the runner's `evaluateBatch`; no level concept | `assessGig` extracted and reused; new level evaluator. |
| L4 | Apply engine and ledger (`src/lib/apply/`, `src/lib/store/applications.ts`, `apply-queue.ts`) | Claim order is `priority` then `DRAIN_ORDER`; no stuck view; three ledger bugs | Stuck detector, `rankKey` ordering, ledger fixes, side-effect-free check. |
| L5 | Platform registry and tagging (`src/lib/accounts/platforms.ts`, `src/lib/metrics/`) | Registry exists; no aliases or hosts; analytics multi-tags at read time | Registry extended; tags stored on the application; chart model. |
| L6 | Health and notification (`src/lib/status/`, `src/lib/notify/`) | Session readiness and issues only; OS notifications only | `getBoardHealth`, light rules, webhook sink, stuck-first sort. |
| L7 | Scheduler (`src/scheduler/`) | `runDailyApply` drains platform by platform; no stuck sweep | 5-minute stuck cron; interleaved drain (needs the WIP). |
| L8 | MCP tools (`src/mcp/tools/`, `src/mcp/server.ts`) | Ignore reason optional; `check_submit` inserts gigs | Four new tools, five changed tools, annotations kept accurate. |
| L9 | MCP Apps (`src/mcp/apps/`) | Six apps registered, four render; one 779-line `app.js`; `openLink` reaches the desktop browser | Per-screen split, two fixed screens, one new screen, edits to three. |
| L10 | Tests and evals | No test renders an app screen; no `happy-dom` | Render-coverage test, failing-first ledger tests, `eval:apply` baseline. |
| L11 | Docs, skills and manifests | Level, tier, band and bucket are not told apart anywhere | ARCHITECTURE sections, skills, `t3/gigradar-plugin.json`, glossary. |
| L12 | User layer (outside this repo) | Slot prompts rank and send from their own queue file | Prompt edits and the cutover. Tracked in the owner's internal tools repo, listed here so the dependency is visible. |

Untouched on purpose: `src/app/` Next routes (no `/boards` route; the optional text table on `/`
is deferred), `next.config.js`, `public/pantheon-web-plugin.json`, `src/lib/apply/autofire.ts` and
`submit-runner.ts` (the submit policy is not changed), `adapter_runs`, rank buckets, source
adapters under `src/lib/sources/` (board-adapter-fixes epic).

## 2. Per-Layer Requirements

### L1 — Config and types

```
NEW KEYS (all optional, absent = today's behavior):
  - Config.apply.priorityLevels[]   id, label, engagement{types[], unknownType},
                                    rate{atLeast, unit, compareAt}, unbanded,
                                    titleKeywords, descriptionKeywords, groupIds
  - Config.apply.unleveled          "drain-last" (default) | "hold"
  - Config.apply.stuckAfterMinutes  default 20
  - SourceConfig.assumeEngagementType   read by the level evaluator only
  - Config.notify.webhookUrl        an "env:VAR" reference, never a raw value
  - Config.ignoreReasons[]          owner additions to the generic preset chips
  - Config.platformAliases          owner aliases applied at registry load

REDACTION:
  - get_config and propose_config_edit redact priorityLevels[].rate.atLeast
  - loadConfig() stays the only reader that resolves the webhook reference

FILES: src/lib/types.ts, src/lib/config/schema.ts, src/mcp/tools/config.ts
NOTE:  types.ts, schema.ts and tools/config.ts are all dirty in the pacing WIP.
```

### L2 — Store and schema

```
ADDITIVE COLUMNS (ensureColumn, no rebuilds):
  - issues.dedupe_key                      TEXT, e.g. stuck:<gigKey>
  - applications.submitted_precision       'instant' | 'day', default 'instant'
  - applications.discovery_board           a PlatformDescriptor id or 'unknown'
  - applications.apply_platforms           JSON array of platformForUrl ids, entry hop first
  - applications.tags_provenance           recorded | backfill-channel | backfill-url |
                                           backfill-source | unknown
  - gigs.priority_level, gigs.priority_reasons   plus a manual-override marker

NEW TABLE:
  - source_runs   source_id, cycle_id, ran_at, outcome (ok | partial | headless-blocked |
                  needs-sign-in | failed), fetched, new, passed, complete (1 | 0 | NULL),
                  error_class. Modeled on tracker_runs.
  - storage for record_board_worked evidence (tabUrl, listingsSeen, lastListingUrl).
    Own table or source_runs rows with an 'attested' origin: the architect picks at outline.

NEW STORE FUNCTIONS:
  - resolveGigForApplicationUrls()   non-inserting twin of gigForApplicationUrls
  - peekNextApplyItem()              read-only, shares the claim's SQL and sort (needs the WIP)
  - source-runs.ts                   record and list, next to tracker-runs.ts

UNCHANGED: applications.channel (raw evidence), scan_cycles, adapter_runs, store setStatus.

FILES: src/lib/store/schema.ts, applications.ts, apply-queue.ts, gigs.ts, index.ts,
       new source-runs.ts; src/lib/notify/issues.ts
NOTE:  applications.ts, apply-queue.ts and index.ts are dirty in the pacing WIP.
```

### L3 — Matching

```
EXTRACT:
  - assessGig(gig, config)   the per-gig gate and tier from evaluateBatch
                             (src/lib/apply/runner.ts:288). Same output as today for a scan.
                             A title-only gig carries assessment: "title-only".
                             aiVerify stays where it is and stays downgrade-only.

NEW:
  - assignPriorityLevel(gig, config) -> { levelId | null, reasons[] }
        src/lib/matching/priority-level.ts. Pure. First match wins.
        Hour and year never cross-convert; another unit is "not comparable", not unbanded.
        Flagged comp anomalies count as unbanded. Title-only imports stay unleveled.
        Reasons carry labels, never numbers.
  - bandPoint(rate, compareAt)   src/lib/apply/pay.ts. Defines upper-mid once.

CALLERS OF assessGig: the runner, check_submit (transient gig), gigForListing,
  gigForApplicationUrls, import_applications, import_tracker_rows, import_source_snapshot.

RUNNER: computes the level next to the tier; recomputes on save_config_section("apply");
  keeps a manual override.
```

### L4 — Apply engine and ledger

```
STUCK:
  - listStuckApplications(now, cfg)   src/lib/apply/stuck.ts. Pure union of:
        blocked / needs-answer reports with no later terminal report;
        started reports and apply_attempts with no outcome after stuckAfterMinutes;
        T3 relay timeouts (src/lib/apply/t3-relay.ts);
        parked queue items whose last status is needs-answer.
  - reportBrowserApply (src/lib/apply/browser-report.ts:38) accepts `started` and
    `blocked` {reason, detail, tabUrl}. No new queue state.

LEDGER (src/lib/store/applications.ts):
  - recordApplication retry branch fills NULL evidence fields (confirmation, resume,
    answers, cover letter) and never replaces known ones
  - date-only submittedAt stored as the start of that local day with 'day' precision;
    a later instant on the same local day upgrades it
  - cap counting includes a day-precision row whose local day overlaps the window
  - inserts happen only in recordApplication, never in a check

ORDERING (src/lib/store/apply-queue.ts:235, src/lib/apply/queue.ts):
  - ClaimApplyItemInput.rankKey, compared element by element:
        [needsCheck, floorBlocked, levelRank, score]
    Absent key = today's behavior exactly.
  - sendability (holds, not_before, company caps, platform budget) filtered before the sort
  - NEEDS THE WIP: score term from scoreQueueCandidate; the prune keeps out-of-band items
    that hold a level; list_apply_queue description text

NOT CHANGED: evaluateAutoFire(), attemptSubmit(), kill switch, caps, dry run, audit log.
```

### L5 — Platform registry and tagging

```
REGISTRY (src/lib/accounts/platforms.ts):
  - PlatformDescriptor gains aliases[] and hosts[]
  - Config.platformAliases applied at load; registerPlatform() unchanged for the user layer

TAGGING:
  - deriveApplicationTags(row, gig)   pure. Explicit arguments first, then derivation.
        linkedin-feed -> linkedin; tracker:<id> via platformForTracker;
        applied-<x> -> apply platform x, discovery unknown; a>b and a/b split into hops;
        email-alerts and import -> unknown
  - recordApplication and import_applications set the three columns

CHART MODEL (src/lib/metrics/):
  - platformLevelChartModel(rows, levels, {groupBy, range}) -> rows of
        {label, total, segments[{levelId, count}], kind: platform | other | unknown}
    Unknown is always the last row. A multi-platform application counts in each row.
    Reuses withApplicationDimensions (application-dimensions.ts); no second mapping.

UNCHANGED: get_analytics_scoreboard, /applied, get_apply_tally.
```

### L6 — Health and notification

```
HEALTH (new src/lib/status/board-health.ts):
  - getBoardHealth(day, opts)   pure, per board: light, cause, crawl outcome, applied vs
        budget, open coverage count, 7-day strip
  - light states: worked | partial | not worked | not yet today | no data
  - rules: a board with signInUrl or an authed source goes green only on an attested
        T3-tab visit; a public board on headless ok with complete = 1;
        "fully worked" needs complete != 0 and zero open coverage gigs
  - open coverage gig: status new, available, holding a level (green when no levels are
        configured), not deduped to an application

NOTIFY (src/lib/notify/issues.ts):
  - raiseIssue accepts dedupeKey; default dedupe stays (source, title)
  - listIssues sorts context.kind === "stuck-application" first; severity stays error
  - auto-resolve on a terminal report, a recorded application or a reasoned ignore
  - webhook sink for error severity, resolved only in the sending process, never logged

UNCHANGED: get_source_health, desktop.ts flag semantics.
```

### L7 — Scheduler

```
  - 5-minute stuck sweep cron in src/scheduler/index.ts, next to the keepalive
  - runner writes source_runs for scheduled scans
  - NEEDS THE WIP: runDailyApply (src/scheduler/daily-apply.ts) interleaves across
    platforms: peek each platform's best key, claim and drain one item on the winner
  - a persistent scheduler unit is user-layer work (L12)
NOTE: index.ts and daily-apply.ts are dirty in the pacing WIP.
```

### L8 — MCP tools

```
NEW:
  - get_board_health                 read-only      new src/mcp/tools file or ops.ts
  - open_board_health                read-only app  src/mcp/apps/register.ts
  - record_board_worked              write          evidence required
  - backfill_application_tags        write, idempotent, dryRun defaults to true
  - list_apply_batch(platform?, limit)   read-only, reserves nothing, returns each
                                     platform's remaining budget

CHANGED:
  - report_browser_apply (tools/apply.ts:116)   statuses started, blocked; ownerAction block
  - update_gig_status, bulk_update_gig_status (tools/gigs.ts:513, :528)   reason required
        when status is "ignored"; clear error otherwise
  - check_submit (tools/drafts.ts:269-296, :482)   inserts nothing; annotation and
        description updated
  - record_application, import_applications (tools/applications.ts:58, :94)   new fields
  - import_tracker_rows, import_source_snapshot (tools/ops.ts:317, :346)   assessGig
  - get_status_summary, list_issues, open_today, list_apply_batch   run the stuck sweep
  - get_config, propose_config_edit   redaction

RULES: every tool keeps an accurate readOnlyHint (annotations.test.ts); nothing under
  src/mcp imports src/app; text summaries lead with the loudest fact.
```

### L9 — MCP Apps

```
STRUCTURE:
  - src/mcp/apps/ui/app.js split into ui/screens/*.js, concatenated by html.ts in a fixed
    order. No build step.
  - per-screen renderer table replaces the fall-through to renderShortlist()
  - openInT3Tab(url, context): app.sendMessage asks the agent to open the preview side
    tab; Copy link is the secondary action. "Open job page" moves onto it.

SCREENS:
  - now-today      renderer (new) with the stuck block on top
  - engagements    renderer (new)
  - boards         new, ui://gigradar/boards.html. Fixed order: stuck cards, lights table,
                   stacked bar chart (Applied on | Found on toggle). createElementNS and
                   textContent only; hidden data table beside the chart.
  - shortlist      inline ignore reason strip (preset chips, note); level badge and filter
  - gig-detail     level badge and reasons, no numbers

STYLE: existing --gr-* tokens; every light is a glyph plus a word; levels use an accent
  ramp computed from the configured count, never green, amber or red.

FILES: src/mcp/apps/register.ts (APP_URIS), views.ts, html.ts, ui/app.css, ui/screens/*
DELETED: the dead updateGigStatusAction under src/app (no caller).
```

### L10 — Tests and evals

```
  - render-coverage test: every APP_URIS key renders its fixture without throwing
    (happy-dom; a new devDependency, not present in package.json today); no-innerHTML check
  - three record_application regressions, written failing first
  - unit suites: assignPriorityLevel, bandPoint, rankKey compare and skip-not-wait,
    deriveApplicationTags over anonymized fixtures of every channel shape, getBoardHealth
    for every light state, listStuckApplications, dedupe and auto-resolve
  - check_submit inserts nothing; ignore reason required
  - annotations.test.ts and the plugin-manifest test cover each new tool and app
  - npm run eval:apply: baseline recorded before the ordering change, rerun after it and
    after the check_submit change
  - npm test and npm run typecheck pass at every slice
```

### L11 — Docs, skills and manifests

```
  - docs/ARCHITECTURE.md: sections at lines 86, 2377, 2614, 2787, 2817
  - docs/mcp-setup.md tool and app tables; docs/t3-integration.md
  - t3/gigradar-plugin.json `apps` gains the boards app
  - .claude/skills/gigradar-apply: stuck protocol, level-order batch; .claude/skills/gigradar
  - .pHive/CONTEXT.md glossary: level, queue priority (rankKey), tier, band, rank bucket
NOTE: the three skills, CLAUDE.md and docs/mcp-setup.md are dirty in the pacing WIP.
```

### L12 — User layer (outside this repo)

```
  - two-line slot-prompt edit: report started before the script, blocked or needs-answer after
  - the sync script passes its ignore note
  - owner config: priority levels, the full-time gate floor lowered to the owner's P4 floor,
    assumeEngagementType on the LinkedIn source, aliases, ignore presets, webhook reference
  - rewritten slot prompts and watchdogs; queue-file import into apply_queue; hardcoded
    floors removed from the prompts; a scheduler unit that survives a reboot
Tracked in the owner's internal tools repo. Public stories carry no personal data.
```

## 2a. Added by owner 2026-12-19

What the three added requirements need from each layer. Existing code was checked first, because
two of the three extend mechanisms that are already on dev.

```
WORK-TOGETHER FLOW FOR STUCK APPLICATIONS
  L2 Store:   a lifecycle record per stuck item, keyed by the dedupe key (stuck:<gigKey>):
              state stuck | reopened | owner-cleared | submitted | abandoned, the blocker,
              tab_url, and a timestamp per transition. Detection stays a derived view; this
              record holds only the working state. Column set on `issues` or a small table:
              the architect picks.
  L4 Apply:   a resume bundle for one stuck item: the gig, the draft, the answers so far,
              the blocker, the tab URL, the answers that answer memory can pre-fill, and the
              assessment-policy verdict when the blocker is a test.
              `blocked.reason` gains `assessment`.
  L8 Tools:   resume_stuck_application(gigKey)   write: marks `reopened`, returns the bundle
              set_stuck_application_state        write: owner-cleared, abandoned (with reason)
              `submitted` is set by record_application through the existing auto-resolve.
              The submit itself still goes through check_submit; nothing bypasses the policy.
  L9 Apps:    each stuck card gets **Work on this with me**. It sends a chat message
              (app.sendMessage); the agent calls resume_stuck_application and opens that
              exact page in the visible T3 side tab. app.openLink is not used, because in T3
              it reaches the system browser. A state chip shows where each item is.
  L11 Skill:  gigradar-apply: reopen, reload context, pre-fill, leave the human part to the
              owner in the same tab, then finish, record and close.
  Follow-up:  the upstream "open in preview tab" host capability (gigradar-t3-plugin epic).

POST-BLAST PACING
  Already on dev: `Config.apply.rateLimits` ({perDay} per platform, schema.ts:373);
    `report_browser_apply status: rate-limited` with a default 24-hour hold
    (store/apply-queue.ts:436); employer caps with a rolling window for named employers
    (src/lib/apply/company-caps.ts, `company_apply_policies`); best-fit role locking with
    `companySlots.defaultMaxOpenPerCompany` (src/lib/apply/company-slots.ts), ranked by fit.
  In the pacing WIP only: built-in platform defaults and the budget resolution (pacing.ts).

  L1 Config:  a per-day application target under `apply.pacing` (owner number, config only);
              a default employer cap for any employer: open at once and rolling window.
              `rateLimits` keeps its shape and stays the owner's explicit override.
  L2 Store:   platform limit observations: platform, limit value, kind (discovered | hit),
              found_at, evidence (the limit notice text), reset_at. Learned, never hardcoded.
  L4 Apply:   effective platform budget reads the latest observation; a hit closes the
              platform until its reset time, not for a flat 24 hours (needs the WIP).
              The drain and list_apply_batch stop at the daily target, filled in level order.
              Sibling ranking at one employer becomes priority level first, then fit; the
              held or skipped siblings carry a reason.
  L8 Tools:   report_browser_apply rate-limited accepts limit, noticeText, resetAt;
              record_platform_limit (write) for a limit found before it is hit;
              limits readable through get_apply_overview or a small read tool.
  RULE:       notice text is third-party text. It is stored as evidence and shown only
              through textContent.

DAILY REPORT
  L6 Status:  getDailyReport(day) in src/lib/status/. Pure composition, no new aggregation:
              applied by platform and level (chart model), limits hit or remaining, employer
              caps applied, stuck items and their states, the per-board check (crawled, fully
              worked, applied) from getBoardHealth, and replies, interviews and rejections
              from the existing application stages and mail outcomes.
  L8 Tools:   get_daily_report(day?)   read-only
              open_daily_report        read-only app
  L9 Apps:    `daily-report` screen (ui://gigradar/daily-report.html), one day at a time
              with previous and next. Same rules as the boards screen.
  Shape:      the owner's interim board-check script in his internal tools repo. That script
              is retired when this view covers it (user layer).
```

## 3. Cross-Layer Dependencies

```
WITHIN THE EPIC:
  L9 any new screen           -> L9 per-screen split and renderer table
  L9 stuck block and cards    -> L4 listStuckApplications, L9 openInT3Tab
  L9 ignore strip             -> L8 reason required (must ship together, or the Ignore
                                 buttons fail)
  L8 check_submit             -> L3 assessGig, L2 resolveGigForApplicationUrls
  L8 import_* tools           -> L3 assessGig
  L6 stuck issues             -> L2 issues.dedupe_key, L4 detector
  L7 stuck cron, L8 sweeps    -> L4 detector, L6 raiseIssue dedupeKey
  L6 getBoardHealth           -> L2 source_runs, attested visits, L5 platformForSource,
                                 L4 detector (a stuck apply makes a board partial)
  L6 coverage predicate       -> L3 level when levels exist, tier green when none
  L9 boards chart             -> L5 chart model
  L5 chart model, by platform -> existing read-time dimensions first; stored tags (L2) later
  L5 chart model, by level    -> L2 gigs.priority_level
  L3 assignPriorityLevel      -> L1 priorityLevels, L3 bandPoint, L3 title-only marker
  L4 rankKey                  -> L2 gigs.priority_level
  L8 list_apply_batch         -> L4 rankKey, L4 sendability filter
  L11 skill text for batches  -> L8 list_apply_batch

ADDED BY OWNER 2026-12-19:
  L9 work-together button     -> L8 resume_stuck_application, L9 openInT3Tab pattern
  L8 resume bundle            -> L4 detector, L2 lifecycle record, existing answer memory
  L6 getDailyReport           -> L6 getBoardHealth, L5 chart model, L4 detector, existing
                                 stages; later L2 limit observations and employer holds
  L4 effective platform budget-> L2 limit observations, pacing PR
  L4 daily target             -> L4 rankKey (fills the target in level order), pacing PR
  L4 employer sibling ranking -> L2 gigs.priority_level

EXTERNAL:
  L4 score term, prune exemption    -> pacing PR on dev
  L7 interleaved drain              -> pacing PR on dev
  L1, L2, L7, L8, L11 file overlap  -> pacing PR on dev (same files, see section 5)
  L12 cutover                       -> L8 list_apply_batch, L4 statuses, owner config
  L6 complete = 1 for some boards   -> board-adapter-fixes epic (until then: partial)
  L9 one-click "Open in T3 tab"     -> gigradar-t3-plugin epic (until then: chat message)
```

The cuts these dependencies allow:

- The app split has no upstream dependency. Everything in L9 waits on it.
- The stuck detector depends only on report statuses, so it can ship before health, tags and
  levels.
- Health can ship before levels, because the coverage predicate has a no-levels form.
- The chart can ship before stored tags and before levels, because the model accepts read-time
  dimensions and an empty level list. Each later arrival adds a toggle or a segment.
- Nothing on the ordering path can be verified against real scoring until the pacing PR lands.

## 4. Layer Map Diagram

```mermaid
graph TD
accTitle: Layer Map Diagram
accDescr: The twelve layers this epic touches and how they depend on each other, with the pacing PR as the one external code dependency
  L12[L12 User layer: slot prompts, owner config] --> L8
  L11[L11 Docs, skills, plugin manifest] --> L8
  L9[L9 MCP Apps: split, today, boards, shortlist, gig detail] --> L8[L8 MCP tools]
  L8 --> L4[L4 Apply engine and ledger: stuck, rankKey, record, check]
  L8 --> L6[L6 Health and notify: getBoardHealth, issues, webhook]
  L8 --> L5[L5 Platform registry, tags, chart model]
  L7[L7 Scheduler: stuck cron, interleaved drain] --> L4
  L7 --> L6
  L6 --> L4
  L6 --> L5
  L6 --> L3[L3 Matching: assessGig, assignPriorityLevel, bandPoint]
  L4 --> L3
  L5 --> L2[L2 Store: additive columns, source_runs]
  L4 --> L2
  L6 --> L2
  L3 --> L1[L1 Config and types]
  L2 --> L1
  L10[L10 Tests and evals] -.-> L9
  L10 -.-> L4
  L10 -.-> L3
  PACING[Pacing PR, not on dev] ==> L4
  PACING ==> L7
  PACING -.-> L1
```

```
HORIZONTAL LAYER MAP
───────────────────────────────────────────────────────────────────────────────────────────
              │ Stuck + ledger     │ Levels + ordering   │ Tags              │ Health + views
──────────────┼────────────────────┼─────────────────────┼───────────────────┼─────────────────
L9 Apps       │ today stuck block  │ level badge, filter │ Found-on toggle   │ boards screen
              │ ignore strip       │ chart segments      │                   │ lights, chart
L8 Tools      │ report statuses    │ list_apply_batch    │ backfill tool     │ get/open_board_
              │ reason required    │ config redaction    │ record/import     │ health, record_
              │ check_submit       │                     │ fields            │ board_worked
L7 Scheduler  │ 5-minute sweep     │ interleaved drain*  │                   │ source_runs write
L6 Health     │ dedupeKey, sort    │ coverage by level   │                   │ getBoardHealth
              │ webhook            │                     │                   │ light rules
L5 Registry   │                    │ chart by level      │ aliases, hosts    │ chart model
              │                    │                     │ deriveTags        │
L4 Apply      │ stuck.ts, record   │ rankKey, prune*     │                   │
L3 Matching   │ assessGig          │ assignPriorityLevel │                   │
              │                    │ bandPoint           │                   │
L2 Store      │ dedupe_key         │ gigs.priority_*     │ 3 application     │ source_runs
              │ submitted_precision│ peekNextApplyItem*  │ columns           │ attested visits
L1 Config     │ stuckAfterMinutes  │ priorityLevels      │ platformAliases   │
              │ notify, ignore     │ unleveled, assume   │                   │
───────────────────────────────────────────────────────────────────────────────────────────
* needs the pacing PR.   L9 everything sits on the per-screen split (prerequisite).
```

## 5. Scope Summary

```
HORIZONTAL SCOPE:
  Layers affected: 12 (11 in this repo, 1 user layer)
  Total items: about 62 from the design, about 80 with the owner additions of 2026-12-19
      config keys 9 · columns 8 · tables 3-4 · pure functions 10 · store functions 3 ·
      new tools 10 · changed tools 12 · app screens 6 (2 fixed, 2 new, 2 edited) ·
      app infrastructure 3 · scheduler changes 3 · test suites about 16 · doc sets 5
  New vs modified: about 44 new, about 36 modified
  Estimated total effort: large. The design's part has every decision made. The owner
      additions do not: they have no design section, no grill and no UI spec yet.

  LARGEST LAYER: L9 MCP Apps (split, two repairs, a new screen with a hand-built chart,
                 edits to two more) with L8 close behind.
  RISKIEST LAYER: L4 and L7 ordering, because it is the only part that depends on code
                 that is not on dev, and it is the part that decides what gets sent.
```

Three facts the vertical plan has to respect:

1. **The pacing WIP overlaps far more than slice B.** Of its 35 dirty paths, this epic also edits
   `types.ts`, `config/schema.ts`, `store/applications.ts`, `store/apply-queue.ts`,
   `store/index.ts`, `apply/queue.ts`, `mcp/tools/apply.ts`, `mcp/tools/config.ts`,
   `mcp/server.ts`, `scheduler/index.ts`, `scheduler/daily-apply.ts`, `annotations.test.ts`,
   `application-ledger.test.ts`, `docs/mcp-setup.md` and the three skills. Slice A's ledger fix,
   report statuses and stuck cron land in those same files. The WIP is not a blocker for them, but
   whichever side merges second has to rebase.
2. **That dirty tree holds more than pacing.** It also carries untracked funding files and source
   and keepalive edits. Whoever lands the pacing PR has to carve it out of a mixed tree, which
   makes its date less certain.
3. **`happy-dom` is a new devDependency.** The render-coverage test in the prerequisite needs it.
4. **The epic has outgrown Medium.** The additions bring a second new screen, a tracked
   lifecycle on stuck items and three more pacing mechanisms. Two of them partly reopen design
   decisions: V5 ("stuck is a derived view, not a state") and the existing employer-cap ranking.
5. **Employer caps are an extension, not a new feature.** Rolling-window caps and best-fit role
   locking already ship on dev. What is missing is a default cap for any employer, level-first
   ranking, and reasons the owner can read.
