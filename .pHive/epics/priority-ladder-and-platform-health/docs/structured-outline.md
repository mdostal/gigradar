# Structured Outline — priority-ladder-and-platform-health

Technical writer, 2026-12-19. Inputs:
- `design-discussion.md` (revision 1 plus §9 addendum and §10 round-2 decisions);
- `horizontal-plan.md`, `vertical-plan.md`;
- `review-architect.md` decisions (a)-(i);
- `review-ui-designer.md`, `ui-spec-work-together-and-daily-report.md`;
- `grill-record.md` (round 1: 0 of 40 open; round 2: 0 of 34 open);
- `research-brief.md`.

This folder is tracked in a public repo. Owner values (thresholds, floors, targets, caps, names,
state paths) appear only as placeholders. The values live in the git-ignored
`docs/private/owner-values.md`. Every `file:line` citation comes from the inputs and was checked
against origin/dev at `8891b96c`, unless it is marked WIP (pacing work in progress, not on dev).

---

## Part 1: Executive Summary

**What and why.** gigradar's apply effort today is a pay-sorted mass spread. The real 4x/day slot
runs live in user-layer T3 prompts that read a TSV the core cannot see. A stuck application (a
CAPTCHA, a sign-in, a question, a broken form) can sit unseen for hours, and nothing shows whether a
board was actually worked on a given day. This epic builds the core spine that fixes all four:
- owner-defined priority levels that order every apply lane;
- learned platform limits, a daily target and employer caps, so the day sends the best work and
  stops;
- stuck applications raised at once and worked together with the owner in a visible T3 tab;
- honest per-board health, a platform-by-level chart and a daily report, all as MCP App views in a
  T3 thread.

It ends with the slot runs taking their work from core.

**How feedback shaped it.** Every change from the original draft traces to a named review or
answer.
- The grill (74 findings over two rounds) and the architect moved the UI from a Next route to MCP
  Apps.
- The architect replaced a new board registry with the existing `PlatformDescriptor` registry,
  made ordering a lexicographic `rankKey` instead of a weight inside the pacing score, and kept
  `aiVerify` downgrade-only.
- The privacy audit moved owner values into an ignored folder.
- The owner then answered Q1: lower the full-time gate floor to his P4 floor in slice B. He also
  added four requirements:
  1. the stuck "work on it together" flow;
  2. post-blast pacing;
  3. an easy daily report;
  4. the full Hive lifecycle.
- Grill round 2 settled those against the UI spec: a stored work state with a lease, a `refused`
  state, ids-only chat messages, limit bounds and feeders, one clock per limit, the full minimum
  of caps, target reservations, and day-close snapshots.

**Locked decisions** (do not reopen without a new grill):
- The surface is MCP Apps (`ui://gigradar/*`) with read-only `open_*` tools, and no Next route
  (architect (a), grill C1/P1).
- `Config.apply.priorityLevels` is top-level, never per group; rank buckets are untouched
  (architect (b)).
- Ordering uses `rankKey = [needsCheck, floorBlocked, levelRank, score]` on the existing hook
  `ClaimApplyItemInput.priority` (`src/lib/store/apply-queue.ts:235`) (architect (c)).
- Stuck detection is derived. Only the human-agent work state is stored, in `stuck_work`, with a
  holder and a lease (design §10.1).
- The submit policy is untouched. `evaluateAutoFire()`/`attemptSubmit()`, the kill switch, the
  caps, the dry run and the audit log all apply. `check_submit` stays advisory, and
  `record_application` is never refused (CLAUDE.md).
- RULE 0: a signed-in board is green only after an attested T3-tab visit. Nothing opens the desktop
  browser. Stuck tabs are reused as is and left open. Limit evidence comes from browser lanes only.
- Privacy: level reasons, chart labels and app payloads carry labels, never numbers;
  `rate.atLeast` is redacted.
- The gate floor change is the owner's own config edit (`b-owner-level-config`), not core code.

**Strategy.** Nine phases in run order:
1. P0, the pacing carve-out, runs in parallel from day one.
2. Slice 0 makes the MCP Apps sound.
3. Slice A1 ships the plain stuck flags and four ledger fixes; A2 adds work-together.
4. Slice D adds `source_runs`, health, the boards view and the daily report.
5. Slice C adds tagging and backfill.
6. Slice B adds levels and ordering, after P0.
7. Slice F adds pacing, after B and P0.
8. Slice E cuts the slot runs over, behind two manual gates.

Slices 0, A, D and C need nothing outside this repo, so the owner sees value before the blocked
work starts.

```
PRODUCT GOALS:
  Success metrics:
    - a stuck application raises a top-ranked flag within the event path (0 latency) or
      stuckAfterMinutes + 5 minutes on the time path; the owner can finish it with the agent in
      one T3 tab
    - every configured board shows a light per day that is never green without evidence
    - the core drain and the slot runs take work in level order inside each platform's
      effective budget, the daily target and employer caps, with zero target overshoot across
      reserving lanes
    - any past day's report renders identically from its day-close snapshot
  Non-goals: board adapter fixes, adjacent-role fit, reverse offers, the installable T3 plugin
             (four chartered follow-on epics); any change to the submit policy engine
  Stakeholders: the owner (single-user install); the dispatcher (p0 assignment, #471 re-point);
                the owner's internal tools repo (slot prompts, cutover)
```

Story count: **36** (33 in this repo, 1 owner-config, 2 user-layer). These are the 34 from
`vertical-plan.md` plus `s0-shared-components` and `p0-pacing-pr`.

---

## Part 2: Detailed Approach

Conventions for every story:
- Migrations are additive: `CREATE TABLE IF NOT EXISTS` in `src/lib/store/schema.ts`, plus
  `ensureColumn()` in `src/lib/store/db.ts` for every column added to an existing table. Raw SQL
  stays inside `src/lib/store`.
- Every new MCP tool gets:
  - an `EXPECTED` row in `src/mcp/__tests__/annotations.test.ts`;
  - a row in `docs/mcp-setup.md`;
  - an `apps` entry in `t3/gigradar-plugin.json` when it opens an app.
- Read-only names match `^(list_|get_|explain_|open_|search_|audit_|propose_|suggest_|check_retainer_)`.
- Store tests use `useTempDb()` (`src/lib/store/__tests__/apply-store-helpers.ts`).
- Every story ends with `npm test` and `npm run typecheck` passing. A story that touches the apply
  engine, ordering or `check_submit` also passes `npm run eval:apply`.

### Phase P0: pacing carve-out

**Goal:** land the pacing and ranking work in progress as its own reviewed PR, so slices B and F
build on merged code. **Depends on:** nothing. The dispatcher assigns an owner.

#### `p0-pacing-pr`
- **Changes.**
  - Carve `src/lib/apply/pacing.ts` (WIP, untracked, 534 lines) out of the main checkout's mixed
    dirty tree (35 paths; it also holds funding, source and keepalive edits), together with its
    `ApplyRankingConfig`/`ApplyPacingConfig` in `src/lib/types.ts` (WIP ~820-885), the
    `ApplyRankingConfigSchema` in `src/lib/config/schema.ts:330` (WIP), the `queue.ts` priority
    `meta` argument, and the `daily-apply.ts` slot claims.
  - Leave the funding and other changes for their own PRs.
- **Interfaces.** `scoreQueueCandidate(item, gig, config, nowMs): number` (WIP
  `pacing.ts:358-426`); `rescoreAndPruneApplyQueue`; `DEFAULT_APPLY_PACING`; `computeSlotBudget`;
  `resolveSlotIndex`. Exactly as written in the WIP. Any reshaping happens in that PR's review,
  not here.
- **Data.** Whatever the WIP adds (no new tables are known).
- **Tests.** `src/lib/apply/__tests__/pacing.test.ts` (WIP) plus the queue and daily-apply tests it
  edits.
- **Acceptance.**
  - Merged on dev.
  - `npm run eval:apply` exits 0, with a baseline recorded for slice B.
  - The epic's own branch rebases cleanly, and the dispatcher states which side rebases.
  - Grill point 2 runs on slices B and F against what merged.

### Phase 0: every registered MCP App renders

**Goal:** fix the two broken apps, give every later screen a place to go, and provide the shared
components and a RULE 0 open helper. **Depends on:** nothing.

#### `s0-app-screen-split`
- **Changes.**
  - `src/mcp/apps/ui/app.js` (779 lines) becomes `ui/screens/{shortlist,gig,draft,weekly}.js`,
    concatenated by `src/mcp/apps/html.ts` in a fixed order.
  - A renderer table keyed by `data-app` replaces the fall-through to `renderShortlist()`
    (`app.js:701-705, 741-754`).
  - There is still no build step, and the `npm run mcp` contract holds.
- **Interfaces.** `SCREENS: Record<AppKey, {render(payload, state): void}>`. An unknown key renders
  the banner error, not the shortlist.
- **Tests.** The existing `src/mcp/__tests__/apps.test.ts` passes unchanged. A snapshot of the four
  working screens' DOM over fixtures is identical before and after.
- **Acceptance.** The four working screens render byte-identical DOM; no screen falls through to
  shortlist.

#### `s0-shared-components`
- **Changes.**
  - New `src/mcp/apps/ui/components/` holds `status.js` (the one `STATUS` table: key, glyph with
    U+FE0E, word, token), `stuckCard.js` (densities `card`, `row`, `timeline`), `lightsTable.js`
    (modes `live`, `day`), `platformLevelChart.js`, `levelPill.js` and `limitRow.js`.
  - `html.ts` concatenates components before screens.
- **Interfaces.** Each component is a pure DOM builder: `(model, opts) => Element`. Data enters only
  through `textContent`, form values and `createElementNS`. The `STATUS` keys are `stuck`,
  `asked`, `reopened`, `owner-cleared`, `refused`, `submitted`, `abandoned`, the board lights
  (`worked`, `partial`, `not-worked`, `not-yet`, `no-data`), the limits (`limit-open`,
  `limit-near`, `limit-closed`, `limit-unknown`), `held`, `skipped`, and the outcomes (`reply`,
  `interview`, `rejection`). `refused` reads "Cleared, not allowed yet", in yellow.
- **Tests.** A component render test over fixtures. The no-`innerHTML` check (a static scan) covers
  `ui/components/` and `ui/screens/`.
- **Acceptance.** No screen formats a status glyph, a level color or a count itself. A grep test
  pins it.

#### `s0-today-engagements-renderers`
- **Changes.**
  - Add Today and Engagements screens for `open_today` and `open_engagements`
    (`src/mcp/apps/register.ts:178-262`).
  - Add a render-coverage test: every `APP_URIS` key renders its fixture without throwing, under
    `happy-dom` (a new devDependency).
- **Tests.** Six apps with six fixtures; each must render, and none may throw.
- **Acceptance.** Both screens render in a T3 thread. **Manual (owner):** a screenshot in light and
  dark.

#### `s0-open-in-t3-tab-helper`
- **Changes.**
  - `openInT3Tab(ids, context)` in `ui/components/` calls `app.sendMessage` with a message built
    from ids only.
  - "Open job page" in Gig detail and Draft review moves onto it (today `openExternal` reaches
    `shell.openExternal`, `McpAppFrame.tsx:306-311`).
  - There is no Copy link on stuck surfaces (design §10.2). The job-page helper keeps none either.
- **Interfaces.** `openInT3Tab({kind: "job" | "stuck", gigKey, episodeId?, reason?, platformId?})`.
  On a host refusal (no session), it shows the banner: "The agent session isn't running. Start it,
  then press again."
- **Tests.** A unit test that the message string contains only the allowed ids. A static test that
  no screen calls `app.openLink`.
- **Acceptance.** No path reaches the system browser (verify evidence).

### Phase A1: stuck flags and ledger fixes

**Goal:** a stuck application is a top-ranked flag at once; the four ledger bugs are fixed.
**Depends on:** Phase 0, for the Today band only.

#### `a-stuck-report-statuses`
- **Changes.** `report_browser_apply` (`src/mcp/tools/apply.ts:116-140`) gains two statuses:
  - `started`;
  - `blocked`, with `reason: captcha | sign-in | verification | assessment | form-tool-failure |
    page-error | other`, a `detail` (third-party text, capped) and a `tabUrl`.

  `reportBrowserApply` in `src/lib/store/apply-queue.ts` stores them. The tool result carries an
  `ownerAction` block. The `gigradar-apply` skill says: leave the tab open (`preview_open
  open:true`) and end the turn with a question.
- **Interfaces.** `ownerAction: {gigKey, episodeId, reason, message}`. Page text appears only as
  `thirdPartyText: {source, text}`.
- **Data.** The new statuses go into the `apply_browser_reports` rows (`schema.ts:928`). No new
  table.
- **Tests.** Schema test for each status; the length cap on `detail`; `ownerAction` present.
- **Acceptance.** Verify evidence: the skill text says to leave the tab open and end the turn.
  **Manual (owner):** one live run.

#### `a-stuck-detector-and-issues`
- **Changes.**
  - A pure `listStuckApplications(now, cfg)` in a new `src/lib/apply/stuck.ts` unions four
    sources:
    - `blocked`/`needs-answer` reports with no later terminal report;
    - `started` reports and `apply_attempts` with no outcome after `apply.stuckAfterMinutes`
      (core default 20);
    - T3 relay timeouts (`src/lib/apply/engine/t3-preview-actuator.ts`);
    - parked `needs-answer` queue items.
  - It derives `episodeStartedAt`.
  - `issues` gains `dedupe_key`. `raiseIssue` (`src/lib/notify/issues.ts`) accepts `dedupeKey`
    (`stuck:<gigKey>:<episodeStartedAt>`), and `listIssues` sorts
    `context.kind === "stuck-application"` first.
  - Auto-resolve fires on a terminal report, a recorded application that postdates the episode,
    a reasoned ignore, or `abandoned`.
  - Triggers:
    - the event path, inside the reporting call;
    - a 5-minute cron in `src/scheduler/index.ts`;
    - a backstop sweep on `get_status_summary`, `list_issues` and `open_today`.
- **Interfaces.** `StuckItem {gigKey, episodeStartedAt, reason, platformId, discoveryBoard?, since,
  source}`. `sweepStuck(now): {raised, resolved}`, which is idempotent.
- **Data.** `issues.dedupe_key TEXT` (`ensureColumn`). The severity CHECK is unchanged
  (`schema.ts:651`).
- **Tests.** Each of the four sources; dedupe per episode; each auto-resolve path; the time path
  paused for a gig with an open `stuck_work` row (stubbed until A2); the sweep is idempotent.
- **Acceptance.** Verify evidence: three triggers, the latency bound, auto-resolve.

#### `a-stuck-today-block`
- **Changes.**
  - Today shows a compact stuck band: `stuckCard(item, {density: "row"})`, at most 3 rows, then
    "All N on Boards" (an in-place switch to `open_board_health` once D lands; until then, "All N
    in the list" expands in place).
  - Stuck-kind issues are filtered out of Today's Needs-you list.
  - In A1 the row's primary action is **Open gig**. A2 adds **Work on this with me**.
  - On the fallback `/` page, stuck-kind issues show only the existing "Open in T3" prompt link,
    and never "Open browser to help clear it" (`src/app/issues/issues-client.tsx:379`).
- **Tests.** Render coverage with a stuck fixture and with none; a filter test that no item shows
  twice. A `/` page test that the host-browser button is absent for stuck kinds.
- **Acceptance.** **Manual (owner):** T3 screenshots in both themes.

#### `a-notify-webhook`
- **Changes.** An optional `Config.notify.webhookUrl`, held as an `env:` reference. It is resolved
  only in the sending process and called by `raiseIssue` for `error` severity, whatever
  `GIGRADAR_DISABLE_NOTIFICATIONS` (`src/lib/t3/plugin.ts:12`) says. The body carries the issue
  title and kind only.
- **Tests.** A secret test: the resolved URL is absent from logs, tool results and errors. A failed
  POST never breaks `raiseIssue`.
- **Acceptance.** Plan-audit and impl-audit pass.

#### `a-ignore-reason-required`
- **Changes.**
  - `update_gig_status` and `bulk_update_gig_status` (`src/mcp/tools/gigs.ts:512-538`) require
    `reason` when `status === "ignored"`, with a clear error. The tool layer only; store `setStatus`
    (`src/lib/store/gigs.ts:705`) is unchanged.
  - The app gets an inline reason strip (`app.js:272,283,357,417,446`): generic preset chips,
    extended by config `ignoreReasons[]`, plus a note.
  - The dead `updateGigStatusAction` (`src/app/actions.ts:53`) is deleted.
- **Tests.** A refusal without a reason on both tools; the strip renders; a bulk ignore carries the
  reason.
- **Acceptance.** Refused without a reason on both tools and in the app (verify evidence).

#### `a-record-application-evidence-precision`
- **Changes** in `src/lib/store/applications.ts:188-290`. Three failing tests come first:
  1. The sync sets applied, records a date only, then a later record brings a confirmation and a
     time. Today both are lost through `:216-231`.
  2. A record with no time after `setStatus applied` turns the observation time into a known date.
  3. A date-only `submittedAt` becomes 00:00Z, which falls on the previous local day.

  Fixes:
  - The retry branch fills NULL evidence (`confirmation`, `resume_used`, `answers_used`,
    `cover_letter_used`) and never replaces known values.
  - A new `submitted_precision` (`instant | day`) stores a date-only value as the start of the day
    in `profile.timezone`. A later instant on the same local day upgrades it.
  - Cap counting (`:714-722`) counts a day-precision row whenever its local day overlaps the window.
- **Data.** `applications.submitted_precision TEXT CHECK IN ('instant','day') DEFAULT 'instant'`.
- **Acceptance.** The three tests are red first, then green (verify evidence).

#### `a-assess-gig-check-submit`
- **Changes.**
  - Extract `assessGig(gig, config)` from the runner's per-gig evaluation
    (`src/lib/apply/runner.ts:~288-420`).
  - Add a non-inserting `resolveGigForApplicationUrls()` next to `gigForApplicationUrls`
    (`applications.ts:~657-690`).
  - `check_submit` (`src/mcp/tools/drafts.ts:285-296`) judges an unknown URL as a transient
    assessed gig. Only `record_application` inserts.
  - The non-green block under `graduated` stays (owner policy). Its tool description changes to
    "side-effect free".
- **Interfaces.** `assessGig(gig, config): {gate, tier, band, groupTiers, assessment: "full" |
  "title-only"}`.
- **Tests.** A runner regression: scan output is identical before and after the extraction.
  `check_submit` leaves the gig count unchanged. Then `eval:apply`.
- **Acceptance.** No insert; scan output unchanged; `eval:apply` baseline recorded. Plan-audit
  passes.

#### `a-imports-assessed`
- **Changes.** `gigForListing`, `gigForApplicationUrls` and the `import_applications`,
  `import_tracker_rows` and `import_source_snapshot` tools run `assessGig`. A title-only gig carries
  `assessment: "title-only"`.
- **Tests.** An import lands with a real tier; a title-only import is labelled.
- **Acceptance.** No import lands at "yellow, score 0" without a reason.

### Phase A2: work on it together

**Goal:** the owner and the agent finish a stuck application in one reused T3 tab. **Depends on:**
A1 and `s0-shared-components`.

#### `a-stuck-work-together`
- **Changes.**
  - A new `src/lib/store/stuck-work.ts` stores the work state.
  - Tools:
    - `resume_stuck_application(gigKey, episodeId)` (write): takes the lease and returns the resume
      bundle;
    - `set_stuck_application_state` (write): the transitions in design §10.1, rows 2-12.
  - `record_application` auto-resolves the open episode it postdates.
  - Queue claims and `check_submit` honor an open, leased row: claims skip it, and `check_submit`
    returns an advisory `workTogether` field.
  - The sweep handles lapses, auto-abandon and the paused time-window.
  - The Today band gets **Work on this with me**, **I cleared it**, **Not cleared yet**,
    **Abandon…** (an inline reason strip with config `stuckAbandonReasons[]`, plus an optional
    "Also ignore this gig") and **Undo**.
  - The skill gains the reopen protocol: reuse the tab with no reload, pre-fill, hand over,
    `check_submit`, submit, record, close.
- **Interfaces.**
  ```
  stuck_work(id INTEGER PK, gig_key TEXT, episode_started_at TEXT, state TEXT CHECK IN
    ('stuck','reopened','owner-cleared','refused','submitted','abandoned'), holder TEXT NULL,
    lease_until TEXT NULL, blocker_json TEXT, tab_url TEXT NULL, tab_url_checked_at TEXT NULL,
    refusal_code TEXT NULL, reason TEXT NULL, actor TEXT, resolved_by TEXT NULL,
    history_json TEXT, updated_at TEXT, UNIQUE(gig_key, episode_started_at))
  ResumeBundle {gigKey, episodeId, gig, draft, answersSoFar, blocker, tabUrl, prefill[],
    assessmentVerdict?, thirdPartyText[]}   // never a resolved secret
  ```
  Config: `apply.stuckLeaseMinutes` (core default 30), `apply.stuckAutoAbandonDays` (core default
  7), `stuckAbandonReasons[]`.
- **Tests.**
  - Every legal transition, and every illegal one refused (the full table).
  - A second lane refused while leased; the lapse returns the row to `stuck` with no re-notify.
  - A time-window event ignored while open; a newer `blocked` report moves owner-cleared back to
    reopened.
  - `refused` and its return path.
  - Abandon resolves the issue and the queue item; Undo restores both.
  - A recorded application from another lane sets `resolved_by`.
  - The bundle holds no secret; the message holds ids only.
- **Acceptance.** **Manual (owner):** one live stuck flow end to end in a reused T3 tab. Automated:
  the same flow driven by a scripted `blocked` fixture. Plan-audit and impl-audit pass. The submit
  still asks `check_submit`.

### Phase D: per-board health, the boards view and the daily report

**Goal:** honest lights, the boards MCP App and the daily report. **Depends on:** Phase 0, and A1
for the stuck models. `f-platform-limits-ledger` ships with this phase.

#### `d-source-runs`
- **Changes.**
  - New `source_runs`, modeled on `tracker_runs` (`src/lib/store/tracker-runs.ts`), in a new
    `src/lib/store/source-runs.ts`.
  - The runner writes one row per source per scan, for both the scheduler and `run_scan`.
  - `scan_cycles` (`schema.ts:727`) stays as the cycle-level row.
- **Interfaces.**
  ```
  source_runs(id, source_id, cycle_id, ran_at, outcome CHECK IN ('ok','partial',
    'headless-blocked','needs-sign-in','failed'), fetched, new, passed, complete INTEGER NULL,
    error_class TEXT NULL)
  ```
  A source may report `complete`. NULL means it can't tell.
- **Tests.** One row per source per scan for both callers; a headless 403/429 maps to
  `headless-blocked`, never `failed`.

#### `d-board-health-model`
- **Changes.**
  - A pure `getBoardHealth(day, opts)` in a new `src/lib/status/board-health.ts`, mapping sources
    to boards through `platformForSource` (`src/lib/accounts/platforms.ts`).
  - `record_board_worked({sourceId|platformId, tabUrl, listingsSeen, lastListingUrl})` (write),
    shown as "agent-attested".
  - `get_board_health` (read-only).
- **Light rules.**
  - A board with `signInUrl`, or a source with auth, is green only after an attested visit.
  - A public board is green on a headless `ok` with `complete = 1`.
  - "Fully worked" needs `complete != 0` and zero open coverage gigs. Until slice B, a green gig
    counts as an open coverage gig.
  - `not-yet` shows before the first slot. `no-data` shows when no runs exist.
- **Tests.**
  - Every light state.
  - A signed-in board with headless `ok` and no visit is not green.
  - `complete = NULL` is never fully worked.
  - An attestation without evidence is refused.
- **Acceptance.** Verify evidence: no green without evidence, per rule.

#### `d-boards-app-stuck-lights`
- **Changes.**
  - `open_board_health` (read-only app tool, `ui://gigradar/boards.html`), registered in
    `src/mcp/apps/register.ts` and `views.ts`.
  - The `boards` screen shows full stuck cards with **Closed today** (Undo there), the lights table
    (glyph plus word, cause line, optional 7-day strip) and Retry source.
  - Updates to `t3/gigradar-plugin.json` `apps`, `docs/mcp-setup.md` and `docs/t3-integration.md`.
  - The tool's text summary leads with the stuck count, then the lights.
- **Tests.** Render coverage with full and empty fixtures; no `innerHTML`; manifest and annotation
  tests.
- **Acceptance.** **Manual (owner):** T3 screenshots at two widths and in two themes. Impl-audit
  passes.

#### `d-platform-chart`
- **Changes.**
  - `platformLevelChartModel({rows, levels?, groupBy, range, day?})` in `src/lib/metrics/`. In D it
    is fed by read-time dimensions (`src/lib/metrics/application-dimensions.ts`).
  - Horizontal stacked bars built with `createElementNS`:
    - Unknown is always the last row, never merged into Other;
    - the footer states the multi-tag rule;
    - a hidden data table sits beside the chart;
    - `role="img"` with an aria sentence.
  - Single color until slice B.
- **Tests.** A model test with no levels, with a multi-platform application and with unknown. The
  hidden table equals the bars.
- **Acceptance.** No `innerHTML`, and the hidden table matches the bars. Impl-audit passes.

#### `d-daily-report`
- **Changes.**
  - A pure `getDailyReport(day)` in a new `src/lib/status/daily-report.ts`, composed only from
    existing models:
    - `getBoardHealth`;
    - `platformLevelChartModel`;
    - `listStuckApplications` with `stuck_work` (A2 joins when present);
    - `applyTally` (`src/lib/store/apply-attempts.ts:342-358`);
    - application stages and inbox follow-ups (`src/lib/store/inbox-followups.ts`).
  - `get_daily_report(day?)` and `open_daily_report` (read-only, `ui://gigradar/daily-report.html`),
    stepping one day at a time.
  - New `daily_report_snapshots(day PK, generated_at, model_version, model_json)`, written by the
    scheduler at the close of the owner's local day. A closed day with no snapshot is
    reconstructed and marked so.
  - The `known` flag per number: "—" with a word means not measured, never a 0.
  - A day with no mail sync marks the outcomes section partial.
  - Tool descriptions and the skills separate this from `get_daily_brief`
    (`src/mcp/tools/applications.ts:34`).
- **Tests.**
  - For today, the report's sections deep-equal the source models.
  - A snapshot matches its reconstruction over fixtures.
  - An empty day, an in-progress day, and a day before `source_runs` existed.
  - Render parity: elements marked `data-metric` match between `boards` and `daily-report` for one
    fixture.
- **Acceptance.** The numbers equal the source models. Impl-audit passes. Grill point 1 is done
  (design §10).

### Phase C: board tagging and backfill

**Goal:** applications store where they were found and where they were sent. **Depends on:**
nothing, except `c-chart-found-on` on D.

#### `c-platform-aliases-and-tag-columns`
- **Changes.**
  - `PlatformDescriptor` gains `aliases?` and `hosts?`, and `Config.platformAliases` is applied at
    registry load.
  - `applications` gains `discovery_board`, `apply_platforms` (a JSON array, entry hop first) and
    `tags_provenance`.
  - A pure `deriveApplicationTags(row, gig)` follows architect (e): `linkedin-feed` maps to
    `linkedin`, `tracker:<id>` goes through `platformForTracker`, `applied-x` gives apply platform x
    with an unknown discovery board, and `a>b` and `a/b` are split into hops.
  - `recordApplication` and `importApplications` set the tags, explicit arguments first.
- **Data.** `tags_provenance CHECK IN ('recorded','backfill-channel','backfill-url',
  'backfill-source','unknown')`. `channel` is untouched.
- **Tests.** Anonymized fixtures of every live channel shape; adding a board needs no core edit.

#### `c-backfill-application-tags`
- **Changes.** `backfill_application_tags({dryRun = true})` is a write tool and idempotent. It
  fills NULLs only and returns counts by provenance. It runs over MCP, so it inherits the T3
  entry's data home.
- **Tests.** A dry run writes nothing; a second run is a no-op; a recorded value is never
  overwritten. A regression check that `get_analytics_scoreboard` and `get_apply_tally` are
  unchanged.
- **Acceptance.** **Manual (owner):** reads the dry-run counts before the real run.

#### `c-chart-found-on`
- **Changes.** Chart rows come from stored tags, with the **Applied on | Found on** toggle and a
  collapsed found-by-applied table, plus the "recorded before tagging" footnote.
- **Tests.** Render coverage in both toggle positions.

### Phase B: priority levels and ordering

**Goal:** owner-defined P1..Pn order every apply lane. **Depends on:** P0 (for three touch points),
A1 (`assessGig`) and D (the UI).

#### `b-levels-config-and-evaluator`
- **Changes.**
  - `Config.apply.priorityLevels`, `apply.unleveled: "drain-last" | "hold"`, and a per-source
    `assumeEngagementType`, in `src/lib/types.ts` and `src/lib/config/schema.ts`.
  - `bandPoint(rate, compareAt)` in `src/lib/apply/pay.ts`: upper-mid is `min + 0.75 × (max −
    min)`, min only gives min, max only gives max.
  - A pure `assignPriorityLevel(gig, config)` in a new `src/lib/matching/priority-level.ts`.
  - `rate.atLeast` is redacted in `get_config` and `propose_config_edit`.
- **Interfaces.**
  ```
  PriorityLevel {id, label, engagement?: {types: EngagementType[], unknownType: "exclude"|"include"},
    rate?: {atLeast, unit: "hour"|"year", compareAt?: "min"|"upper-mid"|"max"},
    unbanded?: "include"|"exclude", titleKeywords?, descriptionKeywords?, groupIds?}
  assignPriorityLevel(gig, config) → {levelId: string|null, reasons: string[]}
  ```
  Rules:
  - Hour and year never cross-convert (`src/lib/matching/gate.ts:422`); an other-unit rate is "not
    comparable" for that level.
  - Flagged comp anomalies count as unbanded.
  - Reasons carry labels, never numbers.
- **Tests.** Units, compare points, unbanded, the source assumption, first match, no-number
  reasons, and redaction.
- **Acceptance.** Plan-audit passes (owner values stay private).

#### `b-level-persistence`
- **Changes.** `gigs.priority_level` and `gigs.priority_reasons` (`ensureColumn`), computed in the
  runner next to the tiers. They are recomputed by `save_config_section("apply")`, and a `manual`
  override survives a rescan. Title-only imports stay unleveled with that reason.
- **Tests.** A rescan keeps the override; a config save recomputes.

#### `b-rank-key-and-apply-batch`
- **Changes.**
  - `ClaimApplyItemInput.rankKey?: (gigKey, needsCheck, meta) => readonly number[]`, compared
    element by element. When it is absent, `priority` and `DRAIN_ORDER` behave exactly as today
    (`apply-queue.ts:42`).
  - The key is built in `src/lib/apply/queue.ts`. Sendability (holds, `not_before`, company caps,
    budget, open `stuck_work` leases) is filtered before the sort, so an item that can't go is
    skipped, never waited on.
  - `list_apply_batch(platform?, limit)` is read-only. It returns the next items, each platform's
    remaining budget, and target progress once F lands. It also runs the stuck sweep.
- **Tests.** The key compare; an absent key gives today's order; the skip; unleveled items drain
  last; `list_apply_batch` reserves nothing. `eval:apply`.

#### `b-pacing-touch-points`
- **Changes.**
  - `rescoreAndPruneApplyQueue` (WIP `pacing.ts:515-518`) keeps out-of-band items that hold a level.
  - `runDailyApply` (`src/scheduler/daily-apply.ts:15-79`) interleaves across platforms with a
    read-only `peekNextApplyItem`, draining one item at a time on the winning platform.
  - The `list_apply_queue` description is fixed (`src/mcp/tools/apply.ts:~78`).
- **Tests.** Budgets are never exceeded, and the best key wins across platforms. Performance audit
  baseline.

#### `b-level-ui`
- **Changes.**
  - A level pill and filter in Shortlist and Gig detail (accent ramp, label only).
  - Level segments in the chart and the report.
  - Coverage by level.
  - "No level" broken out by cause.
- **Tests.** Render coverage; a privacy test that payloads carry labels only.

#### `b-owner-level-config` (owner-config, no core code)
- **Changes.** Through `propose_config_edit`:
  - the owner's levels;
  - the full-time gate floor lowered to his P4 floor (Q1, answered);
  - `assumeEngagementType: full-time` on the LinkedIn source (Q3 default).

  Values come from the private file.
- **Acceptance.** **Manual (owner):** reads the "no level" share and the P4 count on the chart
  before slice E. Plan-audit passes.

### Phase F: post-blast pacing

**Goal:** a set number of applications a day, highest level first, inside learned platform limits
and employer caps. **Depends on:** B and P0, except the ledger story.

#### `f-platform-limits-ledger` (ships with Phase D)
- **Changes.**
  - New `platform_limit_observations(id, platform, value, window CHECK IN ('day','week','month'),
    kind CHECK IN ('discovered','hit'), found_at, reset_at NULL, notice_text, feeder, status CHECK IN
    ('valid','rejected','cleared','expired'))`.
  - Feeds:
    - `report_browser_apply status: rate-limited` gains `limit`, `window`, `noticeText`, `resetAt`;
    - a new `record_platform_limit` (write), for a limit found before it is hit;
    - a new `clear_platform_limit` (write, audited).
  - Readable through `get_apply_overview`, with page text in `thirdPartyText`.
- **Rules** (design §10.3):
  - Browser lanes only. A source-fetch error, a headless 429/403 or a status code without notice
    text is refused.
  - `value` is from 1 to 1000. `resetAt` falls after the observation and within 8 days.
  - A `hit` needs an apply attempt on that platform in the past hour.
  - Out of bounds, an observation is stored `rejected` and raises a warning issue.
  - A `discovered` value expires after 30 days.
- **Tests.** Each bound; each refused feeder; a rejected observation kept as evidence; expiry; text
  only through `textContent`. No enforcement change in this story.
- **Acceptance.** Plan-audit and impl-audit (third-party text) pass.

#### `f-platform-limits-enforced`
- **Changes.**
  - The effective platform budget is the minimum of the owner's `rateLimits.perDay`
    (`schema.ts:373`), the latest valid day-window observation, and the built-in default
    (`src/lib/apply/queue.ts:62`) only when the owner set no value.
  - Week and month windows are enforced over their own windows.
  - A hit closes the platform until `reset_at`, replacing the flat 24-hour hold
    (`apply-queue.ts:436`), and raises a warning issue naming the evidence.
  - New `apply_hold_events(id, at, gig_key, platform, employer_key NULL, limit_type, clock,
    reason_code, detail)` records each refusal.
- **Tests.** The budget with only config, only an observation, both, and neither. A hold ends at
  the reset, no later. The one-clock table (design §10.4).
- **Acceptance.** Plan-audit passes.

#### `f-daily-target`
- **Changes.**
  - `apply.pacing.dailyTarget`, with optional per-level ceilings.
  - New `apply_reservations(id, gig_key, platform, level_id, local_day, expires_at, state CHECK IN
    ('live','consumed','released','expired'))`.
  - `reserve_apply_slots({platform, gigKeys})` (write), plus the core claim internally. Both insert
    only while recorded submissions plus live reservations stay below the target and the budget,
    in one transaction.
  - `record_application` consumes a matching reservation. Blocked and needs-answer reports release
    theirs.
  - Work-together submits are exempt from the target check only.
  - The save warning when the target is above any applicable policy cap, on `save_config_section`
    and `set_submit_policy`.
- **Tests.**
  - Zero overshoot with N concurrent reserving lanes.
  - An absent target behaves exactly as slice B.
  - Spill-down in level order; a ceiling holds.
  - Expiry releases the slot.
- **Acceptance.** Plan-audit passes. The submit policy code is unchanged (a diff check on
  `autofire.ts`, `submit-policy.ts` and `submit-runner.ts`).

#### `f-employer-caps-by-level`
- **Changes.** In `src/lib/apply/company-caps.ts` and `src/lib/apply/company-slots.ts`:
  - One shared cap per employer, plus an optional open-at-once count. The default cap is absent
    unless the owner sets one.
  - Ranking is `(levelRank, fitScore)`. With no levels it is `fitScore` exactly as today
    (`company-slots.ts:108`), and unleveled siblings rank last.
  - Holdback and `immediateReleaseFitScore` (`:158-180`) stay on `fitScore` within a level.
  - An `agency` company is not capped across its postings, and an employer that can't be
    identified is not capped; both get a reason.
  - Reasons come from the binding cause.
  - A stuck top role releases its slot after `apply.stuckSlotHoldHours` (core default 24) with no
    valid lease, or at once on abandon.
  - Holds are written to `apply_hold_events`.
- **Tests.**
  - The higher-level role is locked and the sibling waits with a reason.
  - A late higher-level arrival gets the spent-cap reason.
  - Owner pins still win.
  - Agency and no-company cases.
  - Stuck release.
  - No levels gives today's order.
- **Acceptance.** Plan-audit passes; performance audit.

#### `f-daily-report-pacing`
- **Changes.** Report sections 2-4: target progress with the binding limit ("Stopped by", read from
  `apply_hold_events`), platform limits with "Budget from" and collapsed evidence, and employer
  holds grouped by employer.
- **Tests.** Render with limit, target and cap fixtures; notice text only through `textContent`; a
  snapshot carries the sections.
- **Acceptance.** Impl-audit passes.

### Phase E: slot-run cutover

**Goal:** the slot runs take their work from core. **Depends on:** B and F.

#### `e-apply-skill-and-docs`
- **Changes.**
  - `.claude/skills/gigradar-apply` works from `list_apply_batch` plus `reserve_apply_slots`, with
    the `started`/`blocked` protocol, the work-together protocol and limit reporting.
  - A final pass over `docs/ARCHITECTURE.md` (§86, §2377, §2614, §2787, §2817), `docs/t3-integration.md`,
    `docs/mcp-setup.md` and the `.pHive/CONTEXT.md` glossary (level, queue priority, tier, band,
    rank bucket).

#### `e-parallel-run` (user layer, owner's internal tools repo)
- **Changes.** The new prompt calls only `list_apply_batch` and posts its would-apply list, while
  the old prompt still sends.
- **Acceptance.** **Manual (owner) gate:** the list is in level order, inside each budget, and he
  approves.

#### `e-slot-cutover` (user layer)
- **Changes.**
  - Import the queue TSV into `apply_queue`.
  - Switch the prompts and watchdogs.
  - Remove the hardcoded floors.
  - Make the scheduler unit persistent.
  - Retire the interim board-check script once the report covers it.
- **Acceptance.** **Manual (owner) gate:** the first live slot is watched. The old prompts are kept
  for one clean day.

---

## Part 3: Verification Plan

```
Phase P0 verification:
  Automated: the WIP's own tests; queue and daily-apply suites; eval:apply baseline recorded
  Manual: none
  Tools: vitest, eval:apply

Phase 0 verification:
  Automated: render coverage over every APP_URIS key (happy-dom); no-innerHTML scan over
             ui/screens and ui/components; openInT3Tab message holds ids only; no screen calls
             app.openLink; apps.test.ts unchanged
  Manual (owner): open_today and open_engagements in a T3 thread, light and dark
  Tools: vitest, happy-dom

Phase A1 verification:
  Automated: listStuckApplications per source; dedupe per episode; auto-resolve paths; sweep
             idempotence; webhook secret never echoed; ignore reason refusal on both tools;
             three record_application regressions red-then-green; check_submit inserts nothing;
             runner regression for assessGig; imports tiered; eval:apply
  Manual (owner): one live stuck report with the tab left open; Today band screenshots
  Tools: vitest, eval:apply

Phase A2 verification:
  Automated: full transition table (legal and illegal); lease and lapse; paused time window;
             refused path; abandon and Undo write-through; resolved_by from another lane;
             resume bundle without secrets; ids-only message; scripted blocked-fixture flow
  Manual (owner): one live stuck flow end to end in a reused T3 tab
  Tools: vitest, happy-dom

Phase D verification:
  Automated: source_runs per source per scan for both callers; every light state; no green
             without evidence; chart model cases; render coverage for boards and daily-report;
             report sections equal source models today; snapshot equals reconstruction;
             data-metric parity between boards and daily-report; manifest and annotations
  Manual (owner): open_board_health and open_daily_report screenshots, two widths, two themes
  Tools: vitest, happy-dom

Phase C verification:
  Automated: deriveApplicationTags over every channel shape; backfill dry run writes nothing,
             second run no-op, never overwrites; analytics regression unchanged
  Manual (owner): reads dry-run counts on the live store through MCP
  Tools: vitest

Phase B verification:
  Automated: evaluator cases; bandPoint; reasons without numbers; redaction; override survives
             rescan; rankKey compare and absent-key identity; skip-not-wait; interleave never
             exceeds budget; list_apply_batch reserves nothing; eval:apply against P0 baseline
  Manual (owner): reads the no-level share and P4 count after b-owner-level-config
  Tools: vitest, eval:apply

Phase F verification:
  Automated: observation bounds and refused feeders; expiry; budget min with each input set;
             hold until reset; one-clock table; zero overshoot with concurrent reservations;
             spill-down; ceilings; employer ranking with and without levels; agency, no-company,
             late arrival, stuck release; hold events recorded; report pacing sections; submit
             policy files unchanged (diff check); eval:apply
  Manual (owner): one day of the core drain read against the daily report
  Tools: vitest, eval:apply

Phase E verification:
  Automated: npm test, npm run typecheck (skills and docs only in this repo)
  Manual (owner) gates: read-only parallel run approved; first live slot watched
```

| Acceptance criterion | Test type | Tool | Phase |
|---|---|---|---|
| Every registered app renders | render coverage | vitest + happy-dom | 0 |
| No path reaches the system browser | static + unit | vitest | 0 |
| Stuck flag raised within the stated latency | unit + scheduler | vitest | A1 |
| One flag per episode, auto-resolved | unit | vitest | A1 |
| Ignore needs a reason everywhere | tool + render | vitest | A1 |
| Evidence and time kept on repeat records | store regression | vitest | A1 |
| `check_submit` creates nothing | tool | vitest + eval:apply | A1 |
| Work state follows the transition table | unit | vitest | A2 |
| Only one lane works a stuck gig | unit | vitest | A2 |
| Live stuck flow end to end | manual (owner) | T3 | A2 |
| No board green without evidence | unit | vitest | D |
| Chart, report and boards agree | parity | vitest + happy-dom | D |
| Past day reproducible | snapshot vs reconstruction | vitest | D |
| Tags never overwrite recorded values | tool | vitest | C |
| Level reasons carry no numbers | privacy | vitest | B |
| Level order across platforms within budget | scheduler | vitest + eval:apply | B |
| Learned limits bounded, browser-only | unit | vitest | F |
| Target never overshot by reserving lanes | concurrency | vitest | F |
| Employer holds carry the true reason | unit | vitest | F |
| Slot runs use core order | manual gate (owner) | T3 | E |

**Not verified, and why:**
- Discovery-board accuracy for old history: unknown by design.
- Live DealFrame, the adapter fixes, adjacent fit and the plugin: follow-on epics.
- A load test: single-user scale, so a performance-audit baseline is enough.
- Platform limits from live platforms: we can't summon a limit notice, so fixtures stand in and
  the first real one is read by the owner.
- The `/` text table of board health: deferred.

---

## Part 3b: Cross-Cutting Concerns

**Error handling.**
- Store functions throw on missing keys, as today. Tools turn those into clear MCP errors.
- Detectors and sweeps never throw on one bad row: they skip it and raise a `warning` issue.
- A failed webhook POST is swallowed after one log line that holds no URL.
- An out-of-bounds limit observation is stored as `rejected`, never thrown away. Evidence is kept
  either way.

**Migration.** Every schema change is additive:
- new tables: `source_runs`, `stuck_work`, `platform_limit_observations`, `apply_reservations`,
  `apply_hold_events`, `daily_report_snapshots`;
- new columns: `issues.dedupe_key`, `applications.submitted_precision`,
  `applications.discovery_board`, `applications.apply_platforms`, `applications.tags_provenance`,
  `gigs.priority_level`, `gigs.priority_reasons`.

Each new column is in both `schema.ts` and `ensureColumn`. The only data migration is the tag
backfill, which is dry-run first, fills NULLs only and is idempotent.

**Rollback.**
- Every feature is inert without its config. With no levels, no target, no default employer cap
  and no observations, behavior is identical to today. Each phase has a test for that.
- Rolling back a phase means reverting its PR. The tables it added stay and go unread.
- The cutover keeps the old prompts for a full clean day.

**Performance.** The interleaved drain peeks each platform per claim: O(platforms × queue) at
hundreds of rows. Sibling ranking runs per claim. `apply_platforms` uses `json_each`. The daily
report composes several models. All are trivial at single-user scale, and a performance-audit
baseline is recorded for the interleave, the employer ranking and the report.

**Documentation impact:**
- ARCHITECTURE.md §86 (match bands, levels), §2377 (apply queue, `rankKey`, reservations, stuck
  work), §2614 (rate limits, learned limits, one clock), §2787 (needs-answer and stuck), §2817
  (ledger, precision, tags);
- `docs/mcp-setup.md` (about 14 new tools);
- `docs/t3-integration.md` (three apps, RULE 0 open path);
- `.claude/skills/gigradar*/SKILL.md`;
- the `.pHive/CONTEXT.md` glossary;
- `t3/gigradar-plugin.json` `apps`.

**Security.**
- New write tools: `resume_stuck_application`, `set_stuck_application_state`,
  `record_board_worked`, `record_platform_limit`, `clear_platform_limit`, `reserve_apply_slots`,
  `backfill_application_tags`.
- Third-party text (notice text, blocker detail) travels only in `thirdPartyText` fields and
  renders only through `textContent`.
- The chat message carries ids only.
- The webhook is an `env:` reference resolved only in the sender.
- Owner values never appear in reasons, payloads or public stories.
- Plan-audit covers `a-stuck-report-statuses`, `a-stuck-detector-and-issues`,
  `a-stuck-work-together`, `a-notify-webhook`, `a-assess-gig-check-submit`,
  `b-levels-config-and-evaluator`, `b-owner-level-config` and all of F's enforcement and ledger
  stories, as recorded in cycle state.

---

## Part 4: File Change Manifest

```
CREATE:
  - src/lib/apply/stuck.ts — listStuckApplications, sweepStuck
  - src/lib/store/stuck-work.ts — stuck_work store, transitions, lease
  - src/lib/store/source-runs.ts — source_runs store
  - src/lib/status/board-health.ts — getBoardHealth, light rules
  - src/lib/status/daily-report.ts — getDailyReport, snapshots
  - src/lib/matching/priority-level.ts — assignPriorityLevel
  - src/lib/store/platform-limits.ts — observations, bounds, effective budget
  - src/lib/store/apply-reservations.ts — reservations
  - src/lib/store/apply-hold-events.ts — hold event log
  - src/lib/metrics/platform-level-chart.ts — platformLevelChartModel
  - src/lib/accounts/application-tags.ts — deriveApplicationTags
  - src/mcp/tools/stuck.ts — resume_stuck_application, set_stuck_application_state
  - src/mcp/tools/board-health.ts — get_board_health, record_board_worked, get_daily_report
  - src/mcp/tools/pacing.ts — record_platform_limit, clear_platform_limit, reserve_apply_slots
  - src/mcp/apps/ui/screens/{shortlist,gig,draft,weekly,today,engagements,boards,daily-report}.js
  - src/mcp/apps/ui/components/{status,stuckCard,lightsTable,platformLevelChart,levelPill,limitRow,openInT3Tab}.js
  - tests beside each module in its __tests__ directory (stuck, stuck-work, source-runs,
    board-health, daily-report, priority-level, platform-limits, apply-reservations,
    company-slots additions, application-tags, apps render coverage)
  - src/lib/apply/pacing.ts — via p0-pacing-pr (WIP carve-out)

MODIFY:
  - src/lib/types.ts, src/lib/config/schema.ts — priorityLevels, unleveled, assumeEngagementType,
    pacing.dailyTarget, notify.webhookUrl, ignoreReasons, stuckAbandonReasons, stuck* timings,
    platformAliases, default employer cap
  - src/lib/store/schema.ts, src/lib/store/db.ts — new tables and columns
  - src/lib/store/index.ts — exports
  - src/lib/store/apply-queue.ts — rankKey, peekNextApplyItem, report statuses, hold until reset
  - src/lib/store/applications.ts — retry fill, precision, cap counting, resolve without insert,
    tags, reservation consume, stuck auto-resolve
  - src/lib/store/apply-attempts.ts — applyTally reuse by the report (read only)
  - src/lib/apply/queue.ts — rankKey builder, sendability filter, effective budget
  - src/lib/apply/pay.ts — bandPoint
  - src/lib/apply/runner.ts — assessGig extraction, level computation, source_runs writes
  - src/lib/apply/company-caps.ts, src/lib/apply/company-slots.ts — shared cap, level-first
    ranking, agency rule, reasons, stuck release
  - src/lib/accounts/platforms.ts — aliases, hosts
  - src/lib/notify/issues.ts — dedupeKey, stuck-first sort, webhook sink
  - src/scheduler/index.ts — stuck cron, day-close snapshot
  - src/scheduler/daily-apply.ts — interleave (after P0)
  - src/mcp/tools/apply.ts — report_browser_apply statuses and limit fields; list_apply_batch;
    list_apply_queue description
  - src/mcp/tools/gigs.ts — reason required for ignored
  - src/mcp/tools/drafts.ts — check_submit side-effect free, workTogether field
  - src/mcp/tools/applications.ts — record_application tags and reservation; import assessment
  - src/mcp/tools/ops.ts — sweep on get_status_summary
  - src/mcp/tools/config.ts — redaction of rate.atLeast; target/cap warning
  - src/mcp/server.ts — tool registration
  - src/mcp/apps/register.ts, src/mcp/apps/views.ts, src/mcp/apps/html.ts — boards and
    daily-report apps, concatenation order
  - src/mcp/apps/ui/app.js — reduced to bootstrap and renderer table
  - src/mcp/apps/ui/app.css — status tokens, level ramp
  - src/app/issues/issues-client.tsx — no host-browser button for stuck kinds
  - src/mcp/__tests__/annotations.test.ts, src/mcp/__tests__/server.test.ts — new tools
  - t3/gigradar-plugin.json — apps list
  - package.json — happy-dom devDependency
  - docs/ARCHITECTURE.md, docs/mcp-setup.md, docs/t3-integration.md,
    .claude/skills/gigradar/SKILL.md, .claude/skills/gigradar-apply/SKILL.md, .pHive/CONTEXT.md

DELETE:
  - updateGigStatusAction in src/app/actions.ts (no caller)

UNCHANGED (but affected):
  - src/lib/apply/autofire.ts, src/lib/apply/submit-policy.ts, src/lib/apply/submit-runner.ts —
    the submit policy; a diff check pins them unchanged
  - src/lib/matching/rank-bucket.ts — rank buckets untouched
  - src/lib/matching/gate.ts, src/lib/matching/tiering.ts — read by assessGig, not changed
  - src/lib/metrics/application-dimensions.ts, src/mcp/tools/analytics.ts — reused; regression
  - src/lib/daily/brief.ts — get_daily_brief reads stuck items from the shared detector only
  - src/lib/store/tracker-runs.ts, src/lib/store/scan-cycles.ts — patterns and cycle rows kept
  - next.config.js, public/pantheon-web-plugin.json — no route added
  - user layer (owner's internal tools repo): slot prompts, watchdogs, sync script, queue TSV
```

---

## Part 5: Risk Registry

| # | Risk | Severity | Likelihood | Mitigation | Owner |
|---|---|---|---|---|---|
| 1 | The pacing carve-out slips or lands reshaped | high | medium | `rankKey` depends only on dev's hook; only three named touch points wait; B's fallback uses `DRAIN_ORDER` as the score term | dispatcher, P0 |
| 2 | The cutover stops the main apply lane | high | medium | Read-only parallel run gate; `unleveled: drain-last`; the LinkedIn assumption; old prompts kept a day | E, owner |
| 3 | More full-time roles sent after the floor change | high | high | Level order sends them last; daily target with reservations; employer caps; submit policy unchanged; owner reads the P4 share before E | B, F, owner |
| 4 | Two lanes act on one stuck gig | high | low | Holder plus lease; claims skip it; another lane's resume is refused; `check_submit` advises | A2 |
| 5 | A misread notice closes a platform | medium | medium | Bounds, browser-only feeders, recent-attempt check, warning issue, `clear_platform_limit` | F |
| 6 | Target overshoot by parallel lanes | medium | medium | Transactional reservations; zero overshoot across reserving lanes | F |
| 7 | A board reads green on a guess | medium | low | Attested visit for signed-in boards; `complete` gate; a test per rule | D |
| 8 | Rebase collisions with P0 in shared files | medium | high | The dispatcher says who goes first; slice A splits into A1 and A2 PRs | dispatcher |
| 9 | Report numbers drift from Boards | medium | low | One read model per fact; data-metric parity test; day-close snapshots | D |
| 10 | Owner values leak into reasons or stories | medium | low | No-number reasons, redaction, privacy tests, the git-ignored private file | all |
| 11 | Stuck noise on slow human-in-the-loop applies | low | medium | Time window paused while a work row is open; config window | A1, A2 |
| 12 | The scheduler unit dies on reboot | low | medium | Event path and backstop sweep; persistent unit in E | E |
| 13 | Employer ranking changes existing locks | medium | low | No levels means today's order; owner pins win; tests | F |
| 14 | `happy-dom` diverges from T3's iframe | low | medium | Manual screenshots per phase | 0, D |

**Mitigation for risk 1 (P0).** The plan is written against code that isn't on dev, and the main
checkout mixes it with unrelated work. We contain this three ways:
- The ordering contract (`rankKey`) sits on the hook that already exists on dev, so B's evaluator,
  persistence, batch tool and UI don't depend on the WIP's shape.
- The three places that do (the prune exemption, the interleave, the description) are named stories
  that wait.
- Grill point 2 re-checks B and F against what actually merged before they start.

If P0 is more than a few days out, the dispatcher may start B's first three stories with
`DRAIN_ORDER` as the score term. That choice is recorded, not improvised.

**Mitigation for risk 2 (cutover).** The prompts have no tests, and the owner's main lane runs
through them. The cutover is gated twice:
1. A read-only run lists what the new prompt would apply, next to the old prompt's real sends. The
   owner approves it.
2. The first live slot is watched with the boards view open.

`unleveled: drain-last` and the LinkedIn assumption keep the unleveled share small, so the new
ordering can't starve the lane. The old prompts stay for a full clean day, and switching back is a
prompt edit in the owner's tools repo.

**Mitigation for risk 3 (volume).** The owner chose to lower the floor, so the risk is volume, not
policy. The daily target, enforced by reservation, bounds the day. Level order puts P4 last, and
employer caps stop several P4 roles at one employer. Every send still passes the owner's submit
policy, its cap and the kill switch. Before E, the owner reads the P4 share on the chart.

**Mitigation for risk 4 (two lanes).** The lease is the only lock and it's short. When a lease
lapses, the gig returns to `stuck`. The claim, the batch tool and `resume_stuck_application` all
read the same row in the same transaction as their own write. The design avoids a hard
`check_submit` refusal (it stays advisory). Instead, the skill and the prompts are told to stop on
the `workTogether` field, and a test pins it.

---

## Part 6: Dependency Map

```mermaid
graph TD
  accTitle: Dependency Map
  accDescr: Story and phase dependencies for priority-ladder-and-platform-health, including the external pacing carve-out and the user-layer cutover gates
  P0[p0-pacing-pr] --> B3[b-rank-key-and-apply-batch]
  P0 --> B4[b-pacing-touch-points]
  P0 --> F2[f-platform-limits-enforced]
  P0 --> F3[f-daily-target]
  S0a[s0-app-screen-split] --> S0b[s0-shared-components]
  S0a --> S0c[s0-today-engagements-renderers]
  S0a --> S0d[s0-open-in-t3-tab-helper]
  S0a --> A6[a-ignore-reason-required]
  A1[a-stuck-report-statuses] --> A2[a-stuck-detector-and-issues]
  A2 --> A3[a-stuck-today-block]
  S0c --> A3
  S0b --> A3
  A2 --> A4[a-notify-webhook]
  A2 --> AW[a-stuck-work-together]
  A3 --> AW
  S0d --> AW
  A7[a-record-application-evidence-precision]
  A8[a-assess-gig-check-submit] --> A9[a-imports-assessed]
  A1 --> F1[f-platform-limits-ledger]
  D1[d-source-runs] --> D2[d-board-health-model]
  A2 --> D2
  D2 --> D3[d-boards-app-stuck-lights]
  A3 --> D3
  D3 --> D4[d-platform-chart]
  D2 --> D5[d-daily-report]
  D4 --> D5
  C1[c-platform-aliases-and-tag-columns] --> C2[c-backfill-application-tags]
  C1 --> C3[c-chart-found-on]
  D4 --> C3
  B1[b-levels-config-and-evaluator] --> B2[b-level-persistence]
  A9 --> B2
  B2 --> B3
  A2 --> B3
  B3 --> B4
  B2 --> B5[b-level-ui]
  D4 --> B5
  D5 --> B5
  B2 --> B6[b-owner-level-config]
  B3 --> B6
  F1 --> F2
  B3 --> F3
  B2 --> F4[f-employer-caps-by-level]
  D5 --> F5[f-daily-report-pacing]
  F1 --> F5
  F3 --> F5
  F4 --> F5
  B3 --> E1[e-apply-skill-and-docs]
  A1 --> E1
  F3 --> E1
  E1 --> E2[e-parallel-run]
  B6 --> E2
  F2 --> E2
  F3 --> E2
  F4 --> E2
  E2 --> E3[e-slot-cutover]
```

The `d-daily-report` stuck section joins `stuck_work` when A2 is present. It doesn't block on A2.
This is a change from vertical-plan, where it depended on `a-stuck-work-together`, so that D can
ship with A1. `a-stuck-today-block` likewise no longer depends on `a-stuck-work-together`, per the
A1/A2 split (design §10.9).

**External dependencies:**
- `happy-dom` (devDependency, render tests).
- T3 Code host behavior: `sendMessage` consent and the `openLink` path (`McpAppFrame.tsx:306-318`).
- The Gmail OAuth mail classifier, for report outcomes.
- The dispatcher, for P0's owner and the #471 re-point.
- The owner's internal tools repo, for E.

**Blocking questions:** none block a story. P0's date gates B and F, and the owner's gates gate E.

---

## Part 7: Elicitation — Stress-Testing the Plan

### Why won't this work?

**Failure: the plan is built against a pacing design that merges in a different shape.**
- **Trigger:** P0 is carved out of a mixed tree by someone outside this epic, under review
  pressure, and the score function, the prune or the slot claims change.
- **Impact:** B's touch points and F's enforcement and target stories meet different code, and the
  daily drain could double-count budgets.
- **Signal:** P0's diff touches `scoreQueueCandidate`'s signature or removes
  `rescoreAndPruneApplyQueue`. Grill point 2 flags it before B starts.
- **Our answer:** the contract we rely on (`rankKey` over dev's existing hook) does not depend on
  the WIP. Only three stories touch the WIP's functions, and they wait for grill point 2. We accept
  rework in those three. The rest of B and F holds.

**Failure: the work-together flow is too fiddly to use, and the owner ignores it.**
- **Trigger:** each click costs a T3 consent, the agent session is often not running, and the
  lease lapses while he is away.
- **Impact:** stuck items pile up in `stuck`, and the flow becomes another unread list.
- **Signal:** in the first week, many episodes reach `lease-lapsed` or `unattended` instead of
  `submitted`. The daily report shows it.
- **Our answer:** A1 ships the plain flag first, so a stuck item is visible whether or not the flow
  works. The flow reuses the tab as is, so nothing he did is lost on a lapse. The one-consent cost
  goes away with the plugin epic's `ui/open-preview`. If the numbers stay bad, the lease and
  auto-abandon timings are config.

**Failure: limits learned from pages hold platforms closed by mistake.**
- **Trigger:** an agent misreads an upsell or a weekly banner as a daily limit, or a platform
  states its reset in its own timezone.
- **Impact:** a platform is closed for a day or more, and the target goes unmet.
- **Signal:** a warning issue for every closure, and "Stopped by: platform closed" in the report.
- **Our answer:** bounds reject absurd values and resets. A hit needs a recent apply attempt on
  that platform. Only browser lanes may report, so a headless 429 can't close anything. Every
  closure tells the owner with its evidence, and `clear_platform_limit` undoes it in one audited
  call.

**Failure: health lights stay amber forever on signed-in boards.**
- **Trigger:** green needs an attested T3-tab visit, and agents don't visit every signed-in board
  every day.
- **Impact:** the lights lose meaning ("everything is partial").
- **Signal:** the same boards are partial for a week while applications go out through them.
- **Our answer:** that is honest under RULE 0, and the cause line says "open it in the T3 tab". The
  apply skill records a board-worked visit as a side effect of working a board, so the visits come
  from work the agent already does. If that isn't enough, a daily "visit each signed-in board"
  step goes into the slot prompts in E.

**Failure: the daily report disagrees with what the owner remembers.**
- **Trigger:** applications recorded late (the sync runs the next morning), date-only records, or a
  missed mail sync.
- **Impact:** he stops trusting the numbers.
- **Signal:** a reconstructed day differs from its snapshot, or "partial" marks pile up.
- **Our answer:** day-precision rows count on their local day. A snapshot is taken at day close,
  and a late record after it is shown as an "added after close" note rather than silently changing
  history. Unknowns show as "—" with a word, never 0.

### What assumptions are we making?

- **VERIFIED:** the slot runs read a user-layer TSV, not core's queue (research-raw §TOP-1).
- **VERIFIED:** `ClaimApplyItemInput.priority` exists on dev (`apply-queue.ts:235`).
- **VERIFIED:** `PlatformDescriptor` and `registerPlatform` exist (`src/lib/accounts/platforms.ts`,
  architect).
- **VERIFIED:** `open_today`/`open_engagements` throw today (UI review F3).
- **VERIFIED:** `openLink` reaches the desktop browser in T3 (`McpAppFrame.tsx:306-311`).
- **VERIFIED:** the policy caps are `AutoFireRule.dailyCap` and `resolveSubmitDailyCap`
  (`autofire.ts:174,456,459`).
- **VERIFIED:** employer caps and slots already ship (`company-caps.ts`, `company-slots.ts:108,137,158-180`).
- **VERIFIED:** the owner answered Q1 (lower the floor).
- **ASSUMED:** the LinkedIn full-time assumption is acceptable to the owner (Q3 default, not
  objected to). If he objects, the unleveled share rises and `drain-last` keeps the lane moving.
- **ASSUMED:** `happy-dom` renders the inlined document closely enough. Manual screenshots back it
  up.
- **ASSUMED:** the scheduler unit runs most of the time. It is transient today, and the backstop
  sweep covers gaps.
- **ASSUMED:** the Gmail OAuth classifier runs daily. If not, outcomes are marked partial.
- **RISKY:** P0 lands within days. If not, B and F slip and E with them, while 0, A, D and C are
  unaffected.
- **RISKY:** agents follow the skill's "stop on refusal" and `workTogether` signals. `check_submit`
  stays advisory by policy. If an agent ignores it, a duplicate attempt is possible; the dedupe on
  record and the lease reduce the harm.
- **RISKY:** platform notices are parseable enough to give value and reset. If they aren't, the
  ledger fills with `discovered` entries with no reset, and enforcement falls back to the owner's
  config. That is safe, but the learning is wasted.

### What's the simplest version?

**Must have:**
- Slice 0. Today is broken, and every view sits on it.
- A1: the stuck flag is the owner's top pain, and the ledger bugs corrupt history.
- `d-source-runs`, `d-board-health-model` and `d-boards-app-stuck-lights`: the per-board check he
  asked for.
- B: the reason the epic exists.
- `f-daily-target` and `f-platform-limits-enforced`: post-blast pacing is his stated direction.
- E: without the cutover, none of the ordering reaches the live lane.

**Should have:**
- A2 work-together: high value, but the plain flag already makes stuck items visible.
- The daily report: it composes what exists, at low cost and with high clarity.
- C tagging: it makes the chart durable and adds "found on".
- `f-employer-caps-by-level`: it improves which role is sent at an employer.

**Could cut:**
- `a-notify-webhook`: two other paths already reach the owner.
- The 7-day strip.
- The found-by-applied table.
- Per-level target ceilings.
- `f-daily-report-pacing`: its sections could arrive later with no loss of enforcement.

### What will we wish we had thought of?

- **A second human-agent loop.** Two weeks in, the owner may want the work-together flow for
  needs-answer questions that are not page-bound. Today they go through answer memory, and the card
  already offers an inline answer field. Treating every question as an episode would be over-reach
  now.
- **Lease debt.** We take on debt by making the lease the only lock while `check_submit` stays
  advisory. The trade is acceptable because the submit policy is out of bounds for this epic, and
  the lanes that matter (core drain, slot runs) both read the lease.
- **An unexercised fallback.** We are deferring the `/` text table and an Open in T3 for issues
  that aren't stuck. If T3 is down, the fallback page shows stuck issues with only a prompt link,
  and we accept that.
- **Unvalidated integrations.** The integration we haven't validated is T3's handling of
  `ui/message` when no session is running. If it fails differently than the spec assumes, the
  banner text changes, not the flow.
- **Unconsidered workflows.** The workflow we may have missed is the owner applying on his phone.
  The views are responsive, but the reuse-the-tab step needs the desktop T3 side tab. On the phone,
  the card says so.

### Where are we over-engineering?

- **One-consumer abstractions.**
  - `apply_hold_events` exists only so "which limit stopped the day" is a fact rather than a
    recomputation. It has one consumer, the report, and that is still the right call, because
    without it the report's most useful line would be a guess.
  - `daily_report_snapshots` is also a one-consumer table. We keep it because reproducibility of a
    past day was a grill finding, and reconstruction alone can't account for late records.
- **Configurability nobody asked for.** The lease, auto-abandon, slot-hold and stuck-window timings
  are four knobs no one requested. They exist because the right values are unknown and the
  defaults are guesses. We keep them as core defaults with no UI, which costs a schema line each.
- **Over-sized options.**
  - The per-level target ceilings may be over-built. One daily total filled in level order already
    gives "highest first". We keep the ceilings optional and untested by the owner's config until he
    asks for them.
  - The `window: week | month` support for learned limits may also be early. No platform we know
    of states one yet. We keep the column, but enforce week and month only when an observation
    exists, so the code path stays small.
- **Backward compatibility.**
  - With no levels configured, employer ranking keeps today's `fitScore` order exactly, which
    preserves behavior for every other install. That is the boundary rule, not over-engineering.
  - Keeping `channel` raw beside the tags costs nothing and protects evidence.

---

## Part 8: Decision Points for Sign-Off

**(a) Decisions already locked** (affirm as a group; settled at the design gate, by review or by
standing policy):
1. MCP Apps are the surface, with no Next route; #471 is re-pointed by the dispatcher.
2. Top-level `priorityLevels`; rank buckets untouched; `rankKey` on dev's hook.
3. Detection is derived; `stuck_work` stores only the work state, with a holder and lease, and the
   transition table in design §10.1, including `refused`, lapse, auto-abandon and Undo.
4. The tab is reused as is; there is no Copy link; the chat message carries ids only;
   third-party text appears only in `thirdPartyText`.
5. Learned limits come from browser lanes only, with bounds, a window and expiry; the lower limit
   wins; there is one clock per limit type.
6. The full minimum of caps includes `AutoFireRule.dailyCap` and the policy overrides; the submit
   policy code is unchanged.
7. The target is separate from the policy cap and enforced by reservation; one daily total, with
   optional ceilings.
8. One employer cap; levels rank; with no levels, today's order; agencies and unknown employers are
   uncapped with a reason; a stuck role releases its slot.
9. Day-close snapshots for past days; the report is separate from the brief.
10. The full-time gate floor is lowered to the owner's P4 floor in `b-owner-level-config` (Q1,
    answered).
11. Privacy rules: no numbers in reasons or payloads; owner values only in the private file.
12. The pacing PR: the dispatcher assigns it, through the carve-out story `p0-pacing-pr`.

**(b) Open decisions:**

13. ★ **LinkedIn engagement assumption (owner).** Default: set `assumeEngagementType: full-time`
    on the LinkedIn source. Without it, most of today's queue has no level. Override: leave it
    unset, and `drain-last` still drains the unleveled items after every level.
14. **Reverse-offer send policy (follow-on epic, owner).** Default: approve each company. It
    doesn't block this epic. Override after the positioning call.
15. **Who rebases first when P0 and A1 collide (dispatcher).** Default: whichever merges second
    rebases, and A1 goes first if P0 isn't ready within the first week, because A1 is the owner's
    daily pain. Override if P0 is ready first.
16. **Auto-abandon after unattended days.** Default: the core default of 7 days, with a warning
    issue. Override with `apply.stuckAutoAbandonDays`.

Affirm the locked group, accept the defaults, and weigh in on the ★ item.

---

## Part 9: Multi-Epic Coordination

| This epic | Depends on / feeds | Dependency type | Blocking? |
|---|---|---|---|
| priority-ladder-and-platform-health | p0-pacing-pr (inside this epic, carved from the main checkout) | code | yes, for B and F |
| priority-ladder-and-platform-health | board-adapter-fixes | data quality (`complete` for fractionalfinders, clean Fractionus rates, `Gig.postedBy`, the BambooHR driver, the CLI data home) | no; affected boards read partial, and stuck flags cover the BambooHR failure |
| priority-ladder-and-platform-health | adjacent-role-fit | matching (`redScope`) | no |
| reverse-offer-outreach | this epic | levels (P4), `companies`, the stuck/blocked protocol for DealFrame walls | yes, for its candidate rule |
| gigradar-t3-plugin | this epic | `ui://` apps, `t3/gigradar-plugin.json` `apps`, `openInT3Tab` | no; the plugin adds `ui/open-preview` upstream, which upgrades the button |
| GH #471 / PANT-3053 | this epic | surface | re-point to MCP Apps (dispatcher) |

**Shared state conventions:**
- `t3/gigradar-plugin.json` `apps`: this epic adds `open_board_health` and `open_daily_report`, and
  the plugin epic reads the list. A manifest test pins it.
- `src/mcp/apps/ui/components/`: written here, reused by reverse-offer-outreach's outreach screen.
- `companies.kind = agency`: read here for employer caps, and set by board-adapter-fixes.
- `source_runs.complete`: the column is written here; board-adapter-fixes makes fractionalfinders
  report it.

**Handoff points:**
- `s0-shared-components` merged unblocks the reverse-offer outreach screen.
- `b-level-persistence` merged unblocks reverse-offer-outreach's candidate rule (it needs P4
  levels).
- `d-source-runs` merged unblocks board-adapter-fixes reporting `complete`.
- `openInT3Tab` merged unblocks the plugin epic's upstream `ui/open-preview` work, which then
  replaces the chat-message path.
