# Design Discussion — priority-ladder-and-platform-health

Revision 1, after the A2 grill (`grill-record.md`, 40 findings) and the collaborative review
(`review-architect.md` decisions (a)-(i), `review-ui-designer.md` view spec). Technical writer,
2026-12-19. This folder is tracked in a public repo. Owner-specific values (thresholds, floors,
the retainer, names, state paths) live only in the git-ignored `docs/private/owner-values.md`.
Here they appear as placeholders such as "the owner's P1 hourly threshold" or `<state-dir>`. Every
grill finding is answered by ID in the closing "Grill resolution" table.

## 1. What Are We Doing?

The owner wants his application effort spent on the highest-value work first. He also wants to see
every day whether each board actually got worked, and to hear at once when an application stalls.
Today the ordering is a pay-sorted mass spread. The real 4x/day slot runs live in T3 prompts
gigradar can't see. A stuck application can sit unnoticed for hours.

The review split the original six asks across five epics. **This epic** covers the apply-ordering
and visibility spine:

1. **Prerequisite:** fix the two MCP Apps that don't render (`open_today`, `open_engagements`),
   split `src/mcp/apps/ui/app.js` into per-screen files, and add a RULE 0 "Open in T3 tab" helper.
2. **Slice A:**
   - stuck applications raised as top-ranked flags;
   - a required ignore reason, with an inline reason strip in the app;
   - the `record_application` fix;
   - the `check_submit` fix, which no longer creates gigs and assesses unknown URLs properly.
3. **Priority levels and ordering** (owner-defined P1..Pn), built after the pacing PR lands.
4. **Board tagging** (discovery board plus apply platforms) and the history backfill.
5. **`source_runs` and per-board daily health**, with honest coverage ("fully worked").
6. **The MCP App views** `open_board_health` (with `get_board_health` for agents): stuck list,
   board lights, and the platform-by-level chart.
7. **The slot-run cutover:** the core side here; the prompt rewrites are tracked in the owner's
   internal tools repo.

"Done" means:
- The slot runs and the core drain both take work in level order, within each platform's daily
  budget.
- A stuck application reaches the owner within minutes, with the tab left open in front of him.
- The T3 thread can show a boards view with a light per board that never turns green on a guess.

Every owner number is config. Nothing owner-specific enters `src/`.

**Follow-on epics** (charters only; each gets its own /plan run):

- **board-adapter-fixes.** Fix the board lane bugs this epic depends on but does not own:
  - fractionalfinders pagination: follow pages until they run out, with a page cap, and report
    `complete` to `source_runs`;
  - Fractionus placeholder rates: the source drops recognized placeholders, plus a generic
    `implausible-low` comp-anomaly trigger;
  - braintrust `roleIds: "all"`, keeping the compatible default;
  - an optional Axial `Gig.postedBy`, with the agency registered as `kind: agency`;
  - a BambooHR driver in `src/lib/apply/engine/drivers/` that reads custom single-selects as
    `select` (runs `eval:apply`);
  - a shared CLI data-home preamble so `sources:import` and any CLI print and honour the resolved
    data directory (`--data-home`, refuse to create an empty store without `--init`).

  It also resolves the board the owner calls "fractional IO". If it is fractionaljobs.io, the
  existing source covers it; a new site goes in through `add_source` config only.
- **adjacent-role-fit.** `RoleAreaConfig.redScope: "title" | "title-then-description"`, default
  `title`. A red title becomes yellow and a deterministic description pass (keywords counted against
  `adjacentMinDescriptionHits`) can lift it to green. `hardRedKeywords` is owner config and still
  stops on the title. `aiVerify` stays downgrade-only. The two draft guards read the best group
  tier. Coordinated with the config lane that is adding an adjacent group today.
- **reverse-offer-outreach.** Company-level `outreach_candidates`, plus `companies.size_band` with
  evidence; unknown size is listed as "size needed" and never auto-flagged. A pure
  `flagReverseOffer` reads owner config: levels, seniority words, size limit, the retainer and the
  pitch template, which is owner content pending the positioning call. Every send is approved per
  company. An advisory `check_reverse_offer` honours the kill switch and logs to
  `autofire_decisions`. DealFrame is worked only in the owner's visible T3 tab, and the send is
  recorded with the sequence URL as evidence. The PANT-2986 API adapter comes off the default
  registration, skills and docs (code kept, retirement story after the positioning call). The
  owner's full-time application goes first; the offer follows.
- **gigradar-t3-plugin.** A true installable T3 Code plugin. T3 Code is MIT open source at
  `/pantheon/code/t3code`, and `t3/gigradar-plugin.json` already exists. The plugin ships the MCP
  server and its `ui://` apps with no Next server. It includes an upstream T3 PR that adds a
  host capability such as `ui/open-preview {url}`, or routes `openLink` to the preview side tab, so
  "Open in T3 tab" becomes one click instead of a chat-message fallback. GH #471 / PANT-3053's
  embedded tab should be re-pointed at the MCP Apps from this epic.

## 2. What I Found

**The live slot runs bypass core.** The 4x/day runs are T3 scheduled-task prompts, plus watchdogs.
They rank and apply from `<state-dir>/apply/linkedin-queue.tsv` (897 rows, no priority column
filled) with a LinkedIn Easy Apply script, then sync through a user-layer script. They hardcode
their own ordering and the owner's floors. Core's `runDailyApply` doesn't run because
`apply.dailyDrainTime` is unset. The architect confirmed `gigradar-scheduler.service` is active,
but as a transient systemd-run unit that won't survive a reboot.

**The pacing WIP owns the natural plug point but isn't on dev.** `scoreQueueCandidate`,
`rescoreAndPruneApplyQueue` and `ApplyRankingConfig` exist only in the main checkout's dirty tree
(35 paths, `pacing.ts` untracked). On origin/dev the only hook is `ClaimApplyItemInput.priority`
(`apply-queue.ts:235`).

**Rank buckets can't express levels.** They are per group, display-oriented, and use `min ?? max`
with no unit, no OR and no "unbanded passes". Zero live gigs use them.

**Most placements are inference.** 65% of gigs have no rate, and 84% have no engagement type. On
the queue TSV, the draft's rules leave **61% of rows and 27 of the 37 waiting rows with no level**.
Adding a full-time assumption on the LinkedIn source cuts that to 4% and 2 of 37 (architect,
approximate). Compare point matters: P2 holds 16 rows at min, 53 at upper-mid and 76 at max.

**The core already has a platform registry.** `src/lib/accounts/platforms.ts` has
`PlatformDescriptor`, `BUILTIN_PLATFORMS` (which already maps `linkedin-feed` to `linkedin`),
`platformForSource`, `platformForTracker` and `registerPlatform` for the user layer. Apply-side ids
come from `platformForUrl()` (`queue.ts:455`). The draft's `board-registry.ts` would have been a
third mapping. Analytics already multi-tags (`application-dimensions.ts`), and
`get_analytics_scoreboard` already stacks velocity by platform family.

**Channel history is messy.** Values mix `>`, `/`, `tracker:` prefixes, case variants and host
vs id; 64 rows are `unknown`, and `board_url` is filled on about 2%. 553 applications sit on the
synthetic `linkedin-feed` source and about 240 on `applied-*`.

**Health has no per-source history.** `get_source_health` reports session readiness plus issues.
`scan_cycles` stores only which sources were incomplete, and `adapter_runs` is empty.
`tracker_runs` is the pattern to copy. A source that reads only page 1 of 7 (fractionalfinders)
shows zero open fit gigs, so any coverage-only rule would call it "fully worked".

**The UI surface is MCP Apps, and two of the apps are broken.** T3 renders `ui://` resources in a
sandboxed iframe (`sandbox="allow-scripts allow-forms"`); a Next route can't render there, and
`docs/t3-integration.md` already dropped `/metrics`. `open_today` and `open_engagements` are
registered but `app.js` has no screen for them. They fall through to `renderShortlist()` and
throw. `app.openLink` in T3 ends in `openExternal`, which is the desktop browser, a RULE 0
violation that "Open job page" already commits.

**Stuck signals are partial.** `report_browser_apply` knows `filled`, `needs-answer`,
`rate-limited` and `budget`. `t3_apply_start`/`t3_apply_step` mark T3 applies. The slot-run
script leaves no start marker. `raiseIssue` notifies only through OS desktop notifications, and
the T3 MCP entry sets `GIGRADAR_DISABLE_NOTIFICATIONS=1`. `issues` dedupes on `(source, title)`
with severity `warning|error`.

**The ledger bugs.**
- The ignore buttons in the MCP Apps UI (`app.js:272,283`) send no reason. The dashboard
  `updateGigStatusAction` has no caller. The user-layer sync sets ignored with no note.
- `recordApplication`'s retry branch (`applications.ts:216-231`) drops a new confirmation. The
  insert path keeps an older time (`:243`). A date-only `submittedAt` becomes 00:00Z, which falls
  on the previous local day.
- `check_submit` creates `import:` gigs during a check (`drafts.ts:288`, `applications.ts:671`).
  It also judges imports that never went through the gate; the "nothing matched" yellow there
  really means "never assessed".

## 3. My Proposed Approach

Six slices. The prerequisite and slice A have no dependencies and give the fastest owner payoff.
Levels wait for the pacing PR; tagging and health run alongside it.

**Slice 0: apps prerequisite.**
- Split `app.js` into per-screen files (`ui/screens/*.js`) that `html.ts` concatenates in fixed
  order. There is still no build step.
- Add a per-screen renderer table with Today and Engagements renderers. Today gets the stuck block
  on top.
- Add a render-coverage test: every `APP_URIS` key has a start screen that renders its fixture
  payload without throwing (happy-dom over the inlined document).
- Add a shared `openInT3Tab(url, context)` helper. It calls `app.sendMessage` so the agent runs
  `preview_status` then `preview_open`/`preview_navigate`, with Copy link as the secondary action.
  "Open job page" moves onto it.

**Slice A: stuck flags and ledger fixes.**
- `report_browser_apply` gains two statuses:
  - `blocked`, with `reason: captcha | sign-in | verification | form-tool-failure | page-error |
    other`, a `detail` and a `tabUrl`;
  - `started`.

  A stuck application is a derived view, not a new queue state.
- A pure `listStuckApplications(now, cfg)` in `src/lib/apply/stuck.ts` unions:
  - `blocked`/`needs-answer` reports with no later terminal report;
  - `started` reports and `apply_attempts` with no outcome after `apply.stuckAfterMinutes`
    (default 20);
  - T3 relay timeouts;
  - parked `needs-answer` queue items.
- Triggers:
  - event path: the reporting call raises immediately;
  - time path: a 5-minute scheduler cron;
  - backstop: `get_status_summary`, `list_issues`, `open_today` and `list_apply_batch` run the same
    idempotent sweep.
- `issues` gains `dedupe_key` (`stuck:<gigKey>`) via `ensureColumn`. Severity stays `error`, and
  `listIssues` sorts `context.kind === "stuck-application"` first. The issue resolves on a
  terminal report, a recorded application or a reasoned ignore.
- The owner hears about it three ways:
  - an `ownerAction` block in the tool result: the skill and the prompts leave the blocked tab
    open (`preview_open open:true`) and end the turn with a question, which triggers T3's
    needs-input push;
  - the scheduler's OS notification;
  - an optional `Config.notify.webhookUrl` held as an `env:` reference.
- On the day slice A ships, the slot prompts get a two-line user-layer edit: report `started`
  before the script and `blocked`/`needs-answer` after it. Then the main lane is covered from day
  one.
- Ignore reason:
  - required when `status === "ignored"` on `update_gig_status` and `bulk_update_gig_status`, at
    the tool layer only (store `setStatus` is unchanged);
  - the app gets the inline reason strip: generic preset chips plus config `ignoreReasons[]` plus
    a note;
  - the dead `updateGigStatusAction` is deleted;
  - the user-layer sync passes its note.
- `record_application`: three failing tests first.
  - The retry branch fills NULL evidence fields (confirmation, resume, answers, cover letter) and
    never replaces known ones. This narrows the "retry never rewrites evidence" rule rather than
    reversing it.
  - A new `submitted_precision` (`instant|day`) stores a date-only value as the start of that day
    in `profile.timezone`, with no invented time.
  - A later instant on the same local day upgrades it.
  - Cap counting includes a day-precision row whenever its local day overlaps the window.
- `check_submit`:
  - extract `assessGig(gig, config)` from the runner;
  - add a non-inserting `resolveGigForApplicationUrls()`;
  - judge an unknown URL as a transient assessed gig;
  - insert only in `record_application`.

  The same `assessGig` runs on imports, and title-only imports carry `assessment: "title-only"`.
  The non-green block under `graduated` stays: that is the owner's policy, now fed a real tier.

**Slice B: priority levels and ordering (after the pacing PR).**
- `Config.apply.priorityLevels` is an ordered array. Each level has:
  - `id` and `label`;
  - `engagement: {types: EngagementType[], unknownType}`;
  - `rate: {atLeast, unit, compareAt: min | upper-mid | max}`, default upper-mid;
  - `unbanded: include|exclude`;
  - title and description keywords, and `groupIds`.
- A pure `assignPriorityLevel` in `src/lib/matching/priority-level.ts` returns
  `{levelId | null, reasons[]}`, and the first match wins.
- `bandPoint()` in `pay.ts` defines upper-mid once. Hour and year never cross-convert; an
  other-unit rate is "not comparable" for that level, never treated as unbanded. Flagged comp
  anomalies count as unbanded.
- A per-source `assumeEngagementType` feeds only the evaluator, and its reason says so.
- `apply.unleveled: drain-last | hold`, default drain-last.
- `gigs.priority_level` and its reasons persist via `ensureColumn`, recomputed on config save, with
  manual overrides kept. Reasons never carry numbers ("clears P2 at the upper-mid of the posted
  band"), and `rate.atLeast` is redacted.
- Ordering is a lexicographic `rankKey` on the existing hook: `[needsCheck, floorBlocked,
  levelRank, score]`, with the WIP score ordering items inside a level. When the key is absent,
  behavior is identical to today.
- Sendability (holds, `not_before`, company caps, platform budget) is filtered before the sort. An
  item that can't go now is skipped, never waited on.
- After the WIP lands:
  - the prune keeps out-of-band items that hold a level;
  - `runDailyApply` interleaves across platforms with a read-only `peekNextApplyItem`;
  - `list_apply_queue`'s description is fixed.
- A read-only `list_apply_batch(platform?, limit)` returns the next items in key order plus each
  platform's remaining budget.
- An owner-config step (`b-owner-level-config`, through `propose_config_edit`, no core code) sets:
  - his levels;
  - the full-time gate floor, lowered to his P4 floor (Q1, answered);
  - `assumeEngagementType: full-time` on the LinkedIn source (Q3 default).

  The values come from the private file.

**Slice C: board tagging and backfill.**
- `PlatformDescriptor` gains `aliases` and `hosts`. Owner aliases come through `registerPlatform`
  or `Config.platformAliases`.
- `applications` gains:
  - `discovery_board` (a descriptor id or `unknown`);
  - `apply_platforms` (a JSON array of `platformForUrl` ids, entry hop first);
  - `tags_provenance`.

  `channel` stays as raw evidence. Synthetic sources follow the architect's mapping (`linkedin-feed`
  to `linkedin`, `applied-x` to apply platform x with discovery unknown, `a>b` split into hops).
- A pure `deriveApplicationTags` plus the MCP tool `backfill_application_tags({dryRun = true})`
  fills NULLs only and reports counts by provenance. Running it over MCP means it inherits the T3
  entry's data home.

**Slice D: source_runs, health, coverage and the views.**
- `source_runs` follows `tracker_runs`:
  - outcome `ok | partial | headless-blocked | needs-sign-in | failed`;
  - fetched, new and passed counts;
  - `complete` (1, 0 or NULL when the source can't tell);
  - `error_class`.

  The runner writes it for the scheduler and for `run_scan`. `scan_cycles` stays as the
  cycle-level row.
- `record_board_worked` carries evidence (`tabUrl`, `listingsSeen`, `lastListingUrl`) and is shown
  as "agent-attested".
- `getBoardHealth(day)` and `platformLevelChartModel()` live in `src/lib/status/board-health.ts`
  and `src/lib/metrics/`.
- Light rules:
  - for a board with `signInUrl`, or a source with auth, only an attested T3-tab visit counts
    toward green; a headless result says nothing either way;
  - for a public board, a headless `ok` with `complete = 1` counts;
  - "fully worked" needs `complete != 0` and zero open coverage gigs (status `new`, available,
    holding a level or green when no levels exist, not deduped to an application);
  - states are worked, partial, not worked, "not yet today" before the first slot, and no data;
  - every light carries a glyph and a word.
- `open_board_health` (`ui://gigradar/boards.html`) and `get_board_health` are read-only. The
  `boards` screen, in fixed order:
  1. stuck cards with **Open in T3 tab**;
  2. the lights table;
  3. a horizontal stacked bar chart by apply platform (toggle: discovery board) with one segment
     per level.

  Unknown is always the last row and never merged into Other. A multi-platform application counts
  in each row, and the footer says so. The chart is built with `createElementNS`, labels go in
  through `textContent`, and a hidden data table sits beside it. Levels use an accent ramp, never
  green, amber or red.
- Shortlist and Gig detail get a level badge and filter.
- The offline `/` page may show a read-only text table from the same `getBoardHealth()`.

**Slice E: slot-run cutover.**
- Core side: `list_apply_batch`, the `started`/`blocked` statuses, and the skill text in
  `.claude/skills/gigradar-apply`.
- User-layer stories, tracked in the owner's internal tools repo:
  - the rewritten prompts and watchdogs;
  - importing the TSV into `apply_queue`;
  - deleting the prompts' hardcoded floors;
  - a persistent scheduler unit.
- Parallel run: the new prompt calls only `list_apply_batch` and posts its would-apply list to the
  thread while the old prompt still sends. Then switch.
- After the switch, the prompts claim through `t3_apply_start` and core's LinkedIn driver once
  it's proven live. Until then the interim is the script plus `started`, `check_submit` and
  `record_application`.

## 4. What Could Go Wrong

**High: the pacing PR slips or lands reshaped.** The `rankKey` hook and the level evaluator depend
only on origin/dev. Only three touch points need the WIP: the prune exemption, the interleaved
drain and the description text. If it slips, slice B ships levels and `list_apply_batch` against
`DRAIN_ORDER` as the score term, and the three touch points wait.

**High: the cutover stops the main lane.** The rewritten prompts have no tests. The defenses are:
- a read-only parallel run first;
- `unleveled: drain-last`, so nothing stalls;
- the LinkedIn full-time assumption (owner question 3), which takes the unleveled share from 61%
  to 4%.

**High: misplacement by inference.** Reasons on every assignment, manual overrides and the
per-source assumption keep it explainable. The chart breaks out "no level" by cause.

**Medium: more full-time roles get sent.** The owner answered Q1: the full-time gate floor is
lowered to his P4 floor in slice B (`b-owner-level-config`, through `propose_config_edit`). P4
roles become in-band, so they can be drafted and, under his `graduated` policy, sent. That is a
real change in volume: a large band of full-time roles sits between the old floor and the new
one.
- Level order sends them last.
- The daily target (§9) bounds the day.
- Employer caps by level keep one employer from getting several of them.
- The submit policy, its cap and the kill switch apply unchanged.

The owner reads the P4 share on the boards chart before slice E's cutover gate.

**Medium: health false signals.**
- A partial reader can't go green because `complete` gates "fully worked".
- A signed-in board stays partial until an agent attests a T3 visit.
- An agent's word is the evidence for that visit (the `tabUrl` and the listings seen), and we accept
  that. It is shown as attested, not verified.

**Medium: stuck noise.** A slow human-in-the-loop apply can trip the window. The window is config,
and the issue resolves itself on the next terminal event.

**Medium: privacy.** Level reasons and app payloads carry labels, never numbers.
`propose_config_edit` and `get_config` redact `rate.atLeast`. Stories filed publicly use
placeholders.

**Low: the scheduler unit dies on reboot.** The event path and the backstop sweep still surface
stuck items on the next agent call.

**Low: a required ignore reason breaks callers.** Agents get a clear error, and the app strip
ships in the same slice.

## 5. Dependencies and Constraints

Dependencies:
- The pacing/ranking PR lands on dev before slice B's three WIP touch points (dispatcher).
- GH #471 / PANT-3053 should be re-pointed from `?embed=janus` to the MCP Apps (dispatcher's call),
  so that nobody builds a parallel route.
- The slot-prompt edits in slices A and E live in the owner's internal tools repo.
- board-adapter-fixes supplies `complete` for fractionalfinders and clean Fractionus rates. Until
  then, those boards read partial, which is honest.

Constraints:
- **Core/user boundary:** levels, aliases, ignore presets, health thresholds and the webhook are
  all config, and adding a board never needs a core edit.
- **Submit policy untouched:**
  - ordering picks what is tried next;
  - `evaluateAutoFire()`/`attemptSubmit()`, the kill switch, caps, dry run and the audit log apply
    unchanged;
  - `check_submit` stays advisory, now side-effect free (its annotation and docs change).
- **Secrets:** the webhook is an `env:` reference resolved only in the sending process.
- **RULE 0:**
  - green on a signed-in board needs a T3-tab visit;
  - nothing opens the desktop browser;
  - stuck tabs stay open in front of the owner.
- **Migrations:** additive only.
- **MCP conventions:** annotations, `docs/mcp-setup.md`, `t3/gigradar-plugin.json` `apps`, and no
  `src/app` imports under `src/mcp`.
- **Documentation:** ARCHITECTURE.md §86, §2377, §2614, §2787 and §2817, `docs/t3-integration.md`,
  the gigradar skills, and a glossary entry in `.pHive/CONTEXT.md` that separates level, queue
  priority, tier, band and rank bucket.

## 6. Open Questions

Settled from evidence and the reviews (not asked):
- Thresholds compare at upper-mid.
- Units never cross-convert.
- Unleveled items drain last.
- An item that can't be sent now is skipped.
- The term is "priority level".
- The views are MCP Apps.
- Signed-in boards need a T3 visit for green.
- Date-only applications keep day precision.
- The non-green `check_submit` block stays as policy.
- "Fractional IO" goes to board-adapter-fixes.

**For the owner** (each with the default we proceed on; owner gate passed 2026-12-19 with these defaults, Q1 answered from his own requirement):

1. **Full-time floor and P4.** *ANSWERED by the owner in the requirement itself (2026-12-19): P4 runs
   "down to the full-time jobs … to the bare minimum", i.e. the P4 floor. Decision: lower the full-time
   gate floor to the owner's P4 floor (value in docs/private/owner-values.md) through
   `propose_config_edit` in slice B, so P4 roles are drafted and sent in level order. Submit policy
   itself is untouched.*
2. **Reverse-offer sends** (follow-on epic). *Default: he approves each company's send. He picks a
   wider mode after the positioning call.*
3. **LinkedIn source engagement assumption.** Treat LinkedIn listings with no stated type as
   full-time for placement only? Without it, most of today's queue has no level. *Default: yes,
   set `assumeEngagementType: full-time` on the LinkedIn source. It never changes the stored gig.*

**For the dispatcher:** who lands the pacing PR and when (default: its own PR before slice B), and
whether #471 is re-pointed at the MCP Apps (default: yes).

## 7. Verification Strategy

Most of the risk sits in pure functions, so most of the tests are unit tests:
- `assignPriorityLevel`: units, compare point, unbanded, the assumption, first match, no-number
  reasons;
- `bandPoint`;
- the `rankKey` compare, and the skip-not-wait claim;
- `deriveApplicationTags`, over anonymized fixtures of every live channel shape;
- `getBoardHealth`: every light state, the RULE 0 rules, `complete`;
- `listStuckApplications`, the dedupe key and auto-resolve;
- the three `record_application` regressions, written failing first;
- `check_submit` inserting nothing;
- the required ignore reason.

The rest:
- The app render-coverage test covers every `ui://` start screen, including `boards`, plus a
  no-`innerHTML` check.
- Annotations and plugin-manifest tests cover the new tools.
- `npm run eval:apply` runs for ordering and the `check_submit` change, with a recorded baseline.

```
VERIFICATION PLAN:
  Tools: vitest (npm test), tsc (npm run typecheck), npm run eval:apply, happy-dom app render tests
  Platforms: Node + node:sqlite on Linux; T3 Code MCP Apps iframe (light/dark, default and phone width)
  Automated: levels, rankKey/claim, tags + backfill, health lights, stuck detection + dedupe,
             ledger regressions, check_submit side effects, ignore reason, app screens render
  Manual: one read-only parallel slot run; open_board_health in a T3 thread (light/dark, two widths),
          screenshot attached to the PR; one stuck CAPTCHA flow end to end in a T3 tab
  Not verifying: historical discovery-board accuracy (unknown by design); adapter fixes, adjacent
                 fit and reverse offers (follow-on epics); live DealFrame (not on this path)
```

## 8. Scale Assessment

**SCALE DECISION: Large.** This section first said Medium (14-16 stories, six slices). The TPM's
vertical plan, with the owner's four additions, comes to **34 stories in 7 slices** (0, A, D, C, B,
F, E): 31 in this repo, 1 owner-config and 2 user-layer. About 80 horizontal items across 12
layers.

Why it grew:
- Slice 0 became three stories.
- The four carried ledger bugs became separate stories.
- The UI work is split per screen.
- The owner's additions bring seven more stories and a new slice F (§9): a tracked
  work-together state, a second new screen (the daily report), and three pacing mechanisms.

What hasn't changed:
- The pacing PR still blocks B and most of F.
- E is still a user-layer cutover behind two manual gates.

```
SCALE ASSESSMENT:
  Stories: 34 (31 repo, 1 owner-config, 2 user-layer) in 7 slices, run order 0, A, D, C, B, F, E
  Files affected: ~50-60 (src/lib/apply, matching, store, status, metrics, scheduler,
                  src/mcp/tools, src/mcp/apps, docs, skills, manifests)
  Subsystems: apply queue/scheduler/pacing, applications ledger, matching, source health,
              stuck work state, daily report, MCP tools + apps
  Migration required: yes (additive: issues.dedupe_key, gigs.priority_level/reasons,
                      applications tags + submitted_precision; new tables source_runs,
                      stuck_work, platform_limit_observations; backfill)
  Cross-team coordination: yes (pacing PR owner, #471 lane, owner's internal tools repo)
  Unknowns: 3 (pacing PR timing and shape, #471 re-point, the owner-added items' first grill)

  SCALE DECISION: Large
  RECOMMENDATION: Large, with the existing horizontal/vertical plans; grill the §9 additions
                  before their stories are written (vertical-plan §7, grill point 1)
  RATIONALE: 34 stories, one outside blocker on the ordering core, a live cutover, and new
             owner requirements that have not yet had a grill.
```

SCOPE_CLASS: multi-epic (this epic plus four chartered follow-on epics)

## 9. Addendum: owner-added requirements (2026-12-19)

Four requirements arrived after the design gate. The TPM placed them in `horizontal-plan.md` §2a
and `vertical-plan.md` (slice A, new slice F, slice D, §7). This addendum gives each one a design
position and settles the TPM's three open points. It gets the short grill in vertical-plan §7,
grill point 1, before any of these stories is written. Owner numbers (the target, the caps) are
config only.

### 9.1 Stuck applications: "work on it together"

**What.** A stuck item can do more than raise a flag. The owner and the agent finish it together:

1. The agent reopens that exact page in a visible T3 side tab.
2. It reloads the context and pre-fills what it can.
3. The owner clears the human part (CAPTCHA, sign-in, a test, an answer) in the same tab.
4. The agent submits, records and closes the item.

The states are `stuck → reopened → owner-cleared → submitted | abandoned`.

**Approach.**
- `resume_stuck_application(gigKey)` (write) marks the item reopened and returns a resume bundle:
  - the gig and the draft;
  - the answers so far and the blocker;
  - the tab URL;
  - what answer memory can pre-fill;
  - for an assessment blocker, the owner's assessment-policy verdict.
- `set_stuck_application_state` records owner-cleared, or abandoned with a reason.
- `submitted` is set by `record_application` through the existing auto-resolve.
- `blocked.reason` gains `assessment`.
- In the app, each stuck card gets **Work on this with me**. It uses the slice 0 `sendMessage`
  helper, never `app.openLink`, which reaches the desktop browser in T3. A state chip on the card
  shows where the item is.
- The `gigradar-apply` skill gains the reopen, pre-fill, hand-over, finish, record and close
  protocol.

**Open point (a), settled: V5 holds for detection; only the work state is stored.**
- Whether an item is stuck stays a derived view (`listStuckApplications`), exactly as V5 decided.
- A new small table `stuck_work`, keyed by the stuck dedupe key (`stuck:<gigKey>`), stores only
  the human-agent working state:
  - the state (`reopened | owner-cleared | submitted | abandoned`; plain "stuck" means no row);
  - a snapshot of the blocker;
  - `tab_url`;
  - the abandon reason;
  - a timestamp per transition.
- Illegal transitions are refused.
- A new stuck episode for the same gig (blocked again after a submit attempt) starts a fresh row
  generation, and history is kept.

Rationale:
- Detection must stay reproducible from evidence, or a stale stored "stuck" would outlive the fact.
- But "the owner cleared the CAPTCHA" is not derivable from any report. It's a human event, so it
  has to be stored.
- Putting it in its own table rather than in columns on `issues` keeps `issues` generic, and keeps
  transitions out of a table whose rows auto-resolve.

**Risks.**
- **Medium:** the stored state and the derived view disagree. For example, the work row says
  owner-cleared but a new `blocked` report arrives. Rule: a newer derived event wins, and the work
  row goes back to reopened, with the event as reason.
- **Medium:** the resume bundle carries third-party page text and saved answers into a chat turn.
  It never carries a resolved secret, and it shows notice text through `textContent` only.
- **Low:** the submit after owner-cleared skipping policy. It still asks `check_submit` and goes
  through `record_application`, as with any browser apply.

**Open points.** None for the owner. The one-click open without a chat message waits for the
gigradar-t3-plugin upstream capability.

### 9.2 Post-blast pacing

**What.** After a mass "blast" period, the owner wants the opposite:
- a set number of applications a day, highest level first;
- each platform's daily limit learned from what the platform actually says (the value, when it was
  found, the notice text as evidence, the reset time);
- a cap per employer by level (open at once and in a rolling window), so the best role at an
  employer goes first and every held or skipped sibling carries a readable reason.

**Approach** (slice F, five stories).
- A table `platform_limit_observations` stores: platform, value, `kind: discovered | hit`,
  `found_at`, evidence text and `reset_at`.
- Observations are reported in two ways:
  - through `report_browser_apply status: rate-limited` (new optional `limit`, `noticeText`,
    `resetAt`);
  - through a new `record_platform_limit` when a limit is found before it is hit.
- A hit closes the platform until `reset_at`, instead of today's flat 24-hour hold.
- `apply.pacing.dailyTarget`, optionally per level, is filled in level order by the drain and by
  `list_apply_batch`, which then stop.
- Employer caps extend what ships on dev (`company-caps.ts`, `company-slots.ts`):
  - a default cap for any employer;
  - siblings ranked by priority level, then fit;
  - a reason on each held sibling ("held: a higher-level role at this employer is open").
- An unknown limit stays unknown. Nothing is guessed.

**Open point (b), settled: the daily target is separate from the submit-policy daily cap.**
- The submit policy's `dailyCap` (`schema.ts:275,315`; `autofire.ts:174,456`) is a safety ceiling
  on what the engine may send on its own. CLAUDE.md puts it out of scope for any change here.
- The daily target is a work goal: how many applications to attempt today, by any lane, including
  the browser and slot runs. Those lanes reach the policy only through `check_submit`.
- They answer different questions, so they stay two settings.
- The sends that happen are the smallest of four: the target, the policy cap where it applies, each
  platform's budget, and the employer caps.
- The target can never raise the cap.
- `save_config_section` warns, without refusing, when the target is above the cap under an
  automatic mode, so the owner sees why the day stops short.

**Open point (c), settled: the lower limit wins, and a learned limit can only lower a budget.**
- The effective per-platform budget is the minimum of the owner's configured `rateLimits.perDay`
  and the latest learned observation. If only one exists, it applies.
- A `hit` closes the platform until its reset time, whatever either number says.

Rationale:
- The platform's own notice is evidence of a real ceiling. Going past it risks the owner's
  account, which costs far more than one lost application.
- The owner's config is his intent, so a learned value never raises a budget above it.
- The daily report shows both numbers and which one won.
- An owner who believes an observation is stale clears it with a write tool (an audited action),
  rather than through a config value that silently outranks evidence.

**Risks.**
- **Medium:** level-first sibling ranking changes which role is locked at employers that already
  have locks. Existing owner pins still win, and a test covers it.
- **Medium:** notice text is third-party text. It is stored as evidence, length-capped, and
  rendered only through `textContent`.
- **Medium:** the target and the caps together stop the day early. The daily report says which
  limit stopped it.
- **Low:** observation churn. Only the latest per platform and kind is used, and history stays for
  the report.

**Open points.** Two stories wait on the pacing PR (enforcement and the target). The ledger story
is unblocked and can run beside slice D.

### 9.3 An easy daily report

**What.** One place to read a day:
- applied, by platform and by level;
- limits hit or remaining;
- employer caps applied;
- stuck items and their work states;
- the per-board check (crawled, fully worked, applied);
- replies, interviews and rejections.

**Approach.**
- `getDailyReport(day)` in `src/lib/status/` is a pure composition of existing models, with no new
  aggregation:
  - the chart model;
  - `getBoardHealth`;
  - `listStuckApplications` plus `stuck_work`;
  - the limit observations;
  - employer-cap decisions;
  - application stages and mail outcomes.
- `get_daily_report(day?)` is read-only, and `open_daily_report` is a read-only app showing
  `ui://gigradar/daily-report.html`, one day at a time with previous and next.
- The owner's interim board-check script in his internal tools repo retires once this covers it.

**Open point, settled: a separate screen, not boards with day navigation.**
- Boards is "right now": live lights, current stuck items, an `as of` stamp.
- The report is "a day": a closed day's outcomes, including replies and interviews, which don't
  belong on a live health view.
- They share components (stuck card, lights row, chart) and read models, so the numbers can't
  differ.
- The TPM's moldability note stays: if the UI designer wants one screen, the read model and both
  tools stay as planned.

**Risks.**
- **Medium:** three views (Today, Boards, the daily report) show overlapping facts. One read model
  per fact, plus a test that the report's numbers equal the source models, covers it.
- **Low:** history depth. Days before `source_runs` and tagging exist show "no data" and
  "unknown", not zeros.

**Open points.** None for the owner.

### 9.4 The full Hive lifecycle

**What.** The epic runs plan, execute, verify and ship, with the grill along the way, not just a plan.

**Approach.** Adopt vertical-plan §7 as written:
- `hive:verify` claim-by-claim evidence on every story marked "yes", meaning a fallback, a "never"
  or a manual check;
- plan-audit and impl-audit mapped to the recorded escalations, with the owner-addition rows added;
- three grill points:
  1. before the §9 stories are written;
  2. when the pacing PR lands, against what actually merged;
  3. before `e-parallel-run`;
- one ship per slice in run order (0, A, D, C, B, F, E), with E last behind its two manual gates.

**Risks.**
- **Medium:** lifecycle overhead slows the slices the owner wants soonest. Slices 0, A and D carry
  only the verify rows they need, and grill point 1 covers just §9, not the whole design.
- **Low:** grill point 2 reopens slice B or F after work has started. That is intended: they were
  written against code that wasn't on dev.

**Open points.** None for the owner. The dispatcher decides who lands the pacing PR and which side
rebases (vertical-plan §6).

## 10. Round-2 decisions (grill round 2 against §9)

This section settles the 34 round-2 findings. It takes in `ui-spec-work-together-and-daily-report.md`:
- the client-only `asked` state;
- the two extra transitions (`owner-cleared → reopened` by the owner, `abandoned → stuck` as Undo);
- the shared `STATUS` table;
- the new slice 0 story `s0-shared-components`.

The coordinator's decisions override the UI spec in three places. Each one is noted where it
applies.

### 10.1 `stuck_work`: one state list, a holder with a lease, and the full transition table

**One contract list.** The stored states are `stuck | reopened | owner-cleared | refused |
submitted | abandoned`.
- Detection never writes a row. A row is created at the first transition, and a stuck episode
  with no row displays as `stuck`.
- `stuck` is only stored after a lease lapses or after Undo, so the history keeps every
  transition.
- `asked` (UI spec §1c) is client-only and is never stored.
- `refused` is new: the owner cleared the page, then `check_submit` said no.

**Key and episode.** `stuck_work` has its own integer id, with `UNIQUE(gig_key, episode_started_at)`.
- `episode_started_at` is the time of the first stuck evidence after the gig's last closed row.
  It is deterministic from the evidence, so detection stays derived.
- The issue dedupe key becomes `stuck:<gigKey>:<episode_started_at>`.
- A recorded application resolves the open episode only when its `submitted_at` is at or after
  `episode_started_at`. It records `resolved_by` (the channel, or `work-together`) so a submission
  by another lane is visible, not silent.
- A new `blocked` report after a closed row starts a new episode and a new row.

**Holder and lease.** The row carries `holder` (a T3 thread id, `slot-run:<n>`, or `core-drain`)
and `lease_until`.
- `resume_stuck_application` takes the lease for `apply.stuckLeaseMinutes` (core default 30). Any
  later work-together call by the holder renews it.
- While a lease is valid:
  - queue claims and `list_apply_batch` skip the gig;
  - another lane's `resume_stuck_application` is refused, naming the holder;
  - `check_submit` stays advisory and unchanged in its verdict, but returns a `workTogether:
    {holder, state}` field so the other lane knows to stop.
- A lapsed lease returns the row to `stuck` with reason `lease-lapsed`. The sweep does this, and
  it does not notify again.
- While a row is `reopened`, `owner-cleared` or `refused`, the time-window stuck check is paused for
  that gig. Only an explicit `blocked` or `needs-answer` report counts as a newer event (R2-H7).

| # | From | To | Trigger | Actor | Via | Guard / effect |
|---|---|---|---|---|---|---|
| 1 | stuck (no row, or row `stuck`) | reopened | the agent acts on the chat message | agent | `resume_stuck_application` | No other valid lease. Takes the lease and returns the resume bundle. The tab is reused as is (§10.2). |
| 2 | reopened, owner-cleared | same (renew) | any work-together call by the holder | holder | `resume_stuck_application`, `set_stuck_application_state` | Same holder only. Extends `lease_until`. |
| 3 | reopened | owner-cleared | the owner's **I cleared it**, or the agent observes the page past the blocker | owner (app button) or holder | `set_stuck_application_state` | Needs a valid lease (otherwise "ask the agent first"). Records `actor: owner-app` or `actor: agent` with an observation note (R2-H2). |
| 4 | owner-cleared | reopened | the owner's **Not cleared yet**, or a new explicit `blocked`/`needs-answer` report | owner, or system | `set_stuck_application_state`, or automatic | A time-window event never triggers this. |
| 5 | owner-cleared | submitted | `record_application` with `submitted_at` ≥ episode start | system | auto-resolve | Resolves the issue; the queue item goes to `done`; `resolved_by` is recorded. |
| 6 | owner-cleared | refused | `check_submit` returns `allowed: false` after the owner cleared the page | holder | `set_stuck_application_state {refused, refusalCode}` | Keeps the tab open and releases the lease. The card says why (policy cap, manual mode, closed platform, met target, employer hold, kill switch) and when it may clear. |
| 7 | refused | owner-cleared | the refusal cause has cleared (reset passed, new day, approval given) and a re-check allows it | holder | `set_stuck_application_state` | The agent re-checks first. If the page session expired, the row goes to `reopened` instead. |
| 8 | stuck, reopened | submitted | `record_application` by any lane | system | auto-resolve | As in row 5; covers the case with no row. |
| 9 | reopened, owner-cleared | stuck | the lease lapsed | system (sweep) | automatic | Holder cleared; `tab_url` kept with `tab_url_checked_at`. No re-notify. |
| 10 | stuck, reopened, owner-cleared, refused | abandoned | **Abandon** with a reason | owner | `set_stuck_application_state {abandoned, reason}` | Reason required (UI spec §1d). |
| 11 | stuck, reopened, owner-cleared, refused | abandoned | the posting closed, or unattended beyond `apply.stuckAutoAbandonDays` (core default 7) | system (sweep) | automatic | Reason `posting-closed` or `unattended`. A warning issue tells the owner. |
| 12 | abandoned | stuck | **Undo** | owner | `set_stuck_application_state {stuck, reason: "undo"}` | Allowed while the posting is available. Re-raises the issue with the same episode key and requeues the item as parked. |
| — | submitted | any | — | — | — | Refused: terminal. New evidence starts a new episode (new row). |
| — | abandoned | reopened, owner-cleared | — | — | — | Refused: Undo first (row 12). |
| — | stuck | owner-cleared, refused | — | — | — | Refused: needs a reopen and a holder. |
| — | reopened | refused | — | — | — | Refused: only a cleared item can be refused. |

**Abandon is in auto-resolve (R2-H5).**
- `abandoned` resolves the stuck issue and moves the queue item to `done` with `last_status:
  abandoned`.
- The gig's pipeline status is unchanged, unless the owner ticks "Also ignore this gig" (UI spec
  §1d).
- The detector ignores evidence at or before the abandon time for that gig, so the derived view
  stops calling it stuck.
- Undo (row 12) reverses all three.

**Store precedence (R2-P2).** For "who may act on this gig now", read in this order:
1. `stuck_work` (an open row with a valid lease wins);
2. `apply_queue` (an item for a gig with an open row is treated as parked);
3. `needs_answer` (stays the source of the question text);
4. `issues` (presentation only).

Terminal transitions write through: `submitted` and `abandoned` update the queue item and resolve
the issue in one transaction.

### 10.2 The reopen and the chat message

- **The tab is reused as is.** On reopen the agent runs `preview_status`. If a tab for that host
  is open, it focuses it without navigating or reloading, so a half-filled form and a live
  challenge survive.
- Only when no tab exists does it open `tab_url`. If `tab_url` is dead (expired session), it opens
  the gig's apply URL instead and says the form starts fresh. That is the R2-H4 fallback.
- **No Copy link** on any stuck surface. This overrides UI spec §1b/§1c.
  - A copied URL can reach a browser that isn't the signed-in T3 tab.
  - With no agent session, the banner says "The agent session isn't running. Start it, then press
    Work on this with me again." That covers the phone and the closed-thread case (R2-H8).
- **The chat message carries ids only**: `gigKey`, the episode id, the reason enum and the
  apply-platform id. It never carries the tab URL, the title, the company or any page text. The
  agent gets those from `resume_stuck_application`. Template: `Work on stuck application
  {gigKey} episode {episodeId} ({reason} on {platformId}) with me.`
  - This overrides UI spec §1c, which included `tabUrl`.
  - A unit test asserts that no other field reaches the message (R2-H9).
- **Third-party text in tool results** (the resume bundle, blocker detail, notice text in
  `get_daily_report`, `list_apply_batch` and `get_apply_overview`) is returned only inside a
  `thirdPartyText: {source, text}` field, length-capped. The tool description says it is data, not
  instructions. The skills repeat it.
- **On `/`**, stuck-kind issues show only the existing "Open in T3" prompt link. They never show
  "Open browser to help clear it" (`issues-client.tsx:379`), which opens a browser on the host.
- One T3 consent per click is accepted as the host's cost until the plugin epic's `ui/open-preview`
  lands.

### 10.3 Learned platform limits: bounds, feeders, window, expiry

**Feeders.** Browser lanes only:
- `report_browser_apply status: rate-limited`, from a T3-tab apply or the slot-run script;
- `record_platform_limit`, called by an agent working in a T3 tab;
- core engine drivers running in the owner's visible session (the T3 relay).

Never accepted as evidence: a source-fetch error, a headless 429/403 from `run_scan` or the
scheduler, or an HTTP status without notice text. A non-empty `noticeText` is required.

**Bounds.**
- `value` is an integer from 1 to 1000. A hit is `kind: hit`, never `value: 0`.
- `resetAt` must fall after the observation and within 8 days of it.
- A `hit` must follow an apply attempt on that platform in the previous hour.
- Out of bounds: the observation is stored as `status: rejected` (kept as evidence, never used),
  and a warning issue names it.

**Window.** Each observation carries `window: day | week | month`.
- A day-window value feeds the daily budget.
- Week and month values are enforced over their own windows, counted from recorded submissions.

**Expiry.**
- A `hit` expires at `resetAt`.
- A `discovered` value expires after 30 days and then shows "stale, not used", so a platform that
  raised its limit isn't held down forever.
- The owner can clear an observation with `clear_platform_limit`, an audited write.

**How the owner learns of a closure.** A hit that closes a platform raises a warning issue: "Closed
until {reset} by an observed limit", with the evidence. It shows on Boards and in the daily report
(R2-H10).

### 10.4 One clock per limit type

| Limit | Clock | Read as |
|---|---|---|
| Platform hit | the platform's own reset (`resetAt`) | closed until reset |
| Platform day budget (config, learned day-window, built-in default) | the owner's local day (`profile.timezone`), unless the observation carries a `resetAt` time of day, in which case the platform's reset | submissions on that platform since the clock's last boundary |
| Platform week and month | the observation's window, rolling | submissions in the window |
| Daily target | the owner's local day | recorded submissions plus live reservations since local midnight |
| Submit-policy caps | unchanged: their existing count (`checkDailyCapNotExceeded`, `autofire.ts:172`) | as today (the submit policy is untouched) |
| Employer caps | rolling `windowDays`, plus "open at once" now | as in `company-caps.ts` |

"Which limit stopped the day" (R2-U2) is never recomputed after the fact. When a reservation or
claim is refused, the refusal is written as an `apply_hold_events` row (limit type, the clock it
used, gig, employer, reason code, time). The report reads those rows.

### 10.5 The full minimum (R2-H13)

A send may go now only when every limit below allows it. The submit-policy ones are evaluated by
the existing engine, unchanged.
1. The kill switch is off (`autoFire.killSwitch`).
2. The submit mode permits it. In `manual` only owner-approved sends go; `on-approval` needs the
   approval.
3. The policy cap. In `graduated`, it's the matching `AutoFireRule.dailyCap` (`schema.ts:275`,
   `autofire.ts:456`). In other modes it's `resolveSubmitDailyCap(policy, override)` with the
   per-source, tier and group overrides (`schema.ts:307,315`, `autofire.ts:459`). Both count every
   channel.
4. The platform budget: the minimum of the owner's `rateLimits.perDay`, the latest valid
   day-window observation, and the built-in default (`queue.ts:62`) only when the owner set no
   value. Plus any open hit, and the week and month windows.
5. The daily target, through a reservation (§10.6).
6. Employer caps (§10.7).

For the core engine, items 1-3 are enforced by `evaluateAutoFire()`/`attemptSubmit()` as today, and
items 4-6 by the claim. For a browser lane, `check_submit` reports items 1-6 as advisory. The skills
and prompts must stop on a refusal, and `record_application` is never refused (CLAUDE.md). The save
warning in §9.2 covers every mode that has a cap, on both `save_config_section` and
`set_submit_policy`.

### 10.6 Target counting and reservations (R2-V4, R2-H14, R2-U3)

- The target counts recorded submissions plus live reservations on the local day. A blocked,
  needs-answer or abandoned attempt doesn't use it up: its reservation is released on the report,
  or when it expires.
- **Enforcement is a reservation, not a read.** A new write tool `reserve_apply_slots({platform,
  gigKeys})` (and the core claim, internally) inserts `apply_reservations` rows with gig, platform,
  level, local day, `expires_at` (core default 30 minutes) and state. It inserts only while
  submissions plus live reservations stay below the target and the platform budget, in one
  transaction. `list_apply_batch` stays read-only and shows the remaining count.
  `record_application` consumes a matching reservation.
- **Overshoot bound:** zero across lanes that reserve. A lane that doesn't (the owner applying by
  hand) can overshoot, and its applications are recorded, never refused.
- **One daily total.** Optional per-level values act only as ceilings, for example "lower levels
  may take at most N". Because the total is filled in level order, a short top-level day spills
  down automatically and the day isn't left under target.
- **Work-together submits** count toward the target when recorded, but are exempt from the target
  check, because the owner has already done his part. They are not exempt from items 1-4 or 6.

### 10.7 Employer caps by level (R2-V3, R2-H15, R2-H16, R2-U4, R2-U5)

- **One cap per employer**, shared across levels (count per `windowDays`, plus an optional open-at-once
  count). Levels only rank siblings; there is no cap per level.
- **What counts as "open":** an application at stage applied, screen or interview within the
  window; a live reservation; and an open stuck row while it still holds its slot (below).
- **Default cap:** absent unless the owner sets one. Today's "no budget: every role may go"
  (`company-slots.ts:137`) is unchanged without it. A set default is labelled "your default", next
  to preset caps labelled "from {source}" (`company-caps.ts:11-15`).
- **Ranking:**
  - With levels: `(levelRank, fitScore)`.
  - With no levels configured: `fitScore` exactly as today (`company-slots.ts:108`), which is the
    default for any other install.
  - An unleveled sibling ranks below every leveled one.
  - Holdback, reserved slots and `immediateReleaseFitScore` (`company-slots.ts:158-180`) keep
    working on `fitScore` within a level.
- **Staffing firms and missing employers:**
  - A company of `kind: agency` is not capped across its postings. The cap applies to the end
    client when known; otherwise none applies, with the reason "agency posting, client unknown".
  - A gig with no company gets no cap and the reason "employer unknown".
  - `Gig.postedBy` comes from board-adapter-fixes.
- **Reasons come from the binding cause, never fixed text:**
  - "held: a higher-level role at this employer is open ({level})";
  - "held: this employer's cap is used by an application sent {date}; frees {date}" (the late
    higher-level arrival case);
  - "held: open-at-once limit reached".
- **A stuck top role releases its slot** when its episode is older than `apply.stuckSlotHoldHours`
  (core default 24) with no valid lease, or at once when it is abandoned. The next sibling is
  claimable, with a reason that names the stuck role.

### 10.8 Daily report against the daily brief, and past days (R2-V2, R2-H17, R2-H18, R2-U7)

- **One sentence each.** `get_daily_brief` says what is due from the owner next, a forward-looking
  to-do list. `get_daily_report` says what happened on a day, a backward-looking ledger with
  numbers.
  - The brief's due items take their stuck entries from the same `listStuckApplications` (no
    second detector).
  - Tool descriptions and the skills map "what do I need to do" to the brief and `open_today`,
    and "how did today or yesterday go" to the report.
  - `get_apply_overview` and `get_apply_tally` stay agent read tools with no app. The report reuses
    `applyTally` for its applied counts.
- **The view the owner is told to read once a day** is the daily report. For "right now" it's Today.
- **The open day:** the report shows today as "Day in progress · as of {time}", from the same live
  models (UI spec §2c).
- **Past days are reproducible from a snapshot taken at day close.**
  - The scheduler writes `daily_report_snapshots` (day, generated_at, model version, model JSON)
    when the owner's local day closes.
  - A closed day with no snapshot, read later, is built from the durable records and marked
    "reconstructed": `stuck_work` history, limit observations, `apply_hold_events`, `source_runs`,
    application stages.
  - The parity test compares a snapshot with a reconstruction over fixtures, not two live reads.
- **Replies, interviews and rejections** come from application stages and inbox follow-ups. Mail
  comes from the connected Gmail OAuth classifier (`list_inbox_mail`, an API read, allowed) or from
  outcomes agents record.
  - When no mail sync ran that day, the section is marked partial ("mail not read on this day").
  - Counts are never shown as a measured zero.

### 10.9 Lifecycle, audits, boundary and shipping (R2-H19, R2-C1, R2-C2, R2-U6, R2-P1)

- **Verify rows that need the owner or a live site are marked "manual (owner)":**
  - the live CAPTCHA flow;
  - "the tab stays open";
  - T3 screenshots in two themes;
  - one day of the drain read by the owner.

  The evidence for each is a screenshot or a recorded episode id in the story's verify record.
  Automated verify covers each flow with a scripted `blocked` report fixture. A slice ships on its
  automated evidence. The manual rows are recorded after the ship, and they gate only slice E.
- **Plan-audit is added to the enforcement stories:**
  - `f-platform-limits-ledger` (its write tools);
  - `f-platform-limits-enforced`;
  - `f-daily-target`;
  - `f-employer-caps-by-level`;
  - `a-stuck-work-together`.

  They are recorded in `.pHive/cycle-state/priority-ladder-and-platform-health.yaml`.
- **Slice F is inside this epic's boundary.** The U7 row is amended.
- **Slice A ships in two parts:**
  - **A1:** stuck flags, the Today band in its plain form, the ledger fixes, the ignore reason,
    `check_submit`.
  - **A2:** work-together.

  The plain flag reaches the owner without waiting for the work-together flow or a live CAPTCHA.
  `f-platform-limits-ledger` ships with slice D's ship.
- **What "ship" means:**
  - B and F ship after `p0-pacing-pr` merges.
  - E ships when `e-apply-skill-and-docs` merges. The two user-layer stories close in the owner's
    internal tools repo, and the epic counts as shipped when their gates are recorded there.
- **The pacing PR owner:** the dispatcher assigns it. A carve-out story, `p0-pacing-pr`, is added
  to this epic: it carves the pacing and ranking changes out of the mixed dirty tree into their own
  PR, with their own tests, before B and F.

## Review conflicts and how they were settled

| Point | Architect | UI designer | Picked |
|---|---|---|---|
| View tool name | `open_board_health` | `open_boards` | Architect's, as the coordinator directed. One name across tool, manifest and docs. |
| A Next `/boards?embed=janus` render | No route; a text table on `/` only | Optional thin React render if #471 needs it | Architect's. It matches the recorded T3 decision and the plugin path. If #471 still needs a route after the re-point, that is a later story. |
| Reverse offers screen | Reverse-offer data model | `open_outreach` screen spec | Both move to reverse-offer-outreach, with the UI spec kept as its input. |
| Ignore reason input | Select plus free text | Preset chips plus note, config `ignoreReasons[]` | UI designer's (a superset; same server contract). |
| `app.js` restructuring | Per-screen renderer table first | Split into per-screen files | Both (slice 0). |
| Copy link on stuck cards (UI spec §1b, §1c) | — | Secondary action, and the no-session fallback | Removed, by coordinator decision: a copied URL can reach a browser that is not the signed-in T3 tab (RULE 0). The no-session banner asks the owner to start the session instead (§10.2). |
| Chat message contents (UI spec §1c) | — | Trusted fields including `tabUrl` | Ids only (gigKey, episode, reason enum, platform id), by coordinator decision; the agent gets the URL from `resume_stuck_application` (§10.2). |
| Reopen behaviour (UI spec §1c) | — | "Reuse or open" the tab | Reuse as is, no reload; open `tab_url` only when no tab exists (§10.2). |
| States (UI spec §1a) | — | Five stored states plus client-only `asked` | Adopted, plus `refused` and the lapse transition; `STATUS` gains a `refused` entry ("Cleared, not allowed yet", yellow) (§10.1). |

## Grill resolution

R = resolved by a stated decision here; A = accepted with justification; S = split to a named
follow-on epic, with this epic's stance stated.

| ID | Status | Resolution |
|---|---|---|
| V1 | R | "Embedded T3 page" means the MCP App `ui://gigradar/boards.html` via `open_board_health`. No Next route; #471 to be re-pointed (§3 D, conflicts table). |
| V2 | R | `discovery_board` = `PlatformDescriptor.id` or `unknown`; `apply_platforms` = `platformForUrl` ids; `source_runs` per source, mapped to a board via `platformForSource`; synthetic sources mapped explicitly (§3 C, D). |
| V3 | R | One term: "priority level" (P1..Pn), `apply.priorityLevels`. "Ladder" is not used in code, UI or docs. A CONTEXT.md glossary separates level, queue priority (`rankKey`), tier, band and rank bucket. |
| V4 | R | Coverage predicate fixed: open coverage gig = status new, available, holding a level (or green when none configured), not deduped. It moves with levels by design. |
| V5 | R | No new queue state. `blocked`/`started` are report statuses; stuck is a derived view; it ranks first by a sort rule on `context.kind`; severity stays `error`. Refined in §9.1: detection stays derived; only the human-agent work state is stored, in `stuck_work`. |
| H1 | R | Slice A: a non-inserting resolve, a transient gig judged through `assessGig`, inserts only in `record_application`. The non-green block stays as owner policy. |
| H2 | S | Pagination fix in board-adapter-fixes. Here, `complete` gates "fully worked", so a page-1 reader shows partial. |
| H3 | S | Source fix and `implausible-low` trigger in board-adapter-fixes. Here, flagged comp anomalies count as unbanded in the level evaluator. |
| H4 | R | `assessGig` is extracted in slice A and runs on imports; title-only imports stay unleveled with that reason. |
| H5 | S | BambooHR driver in board-adapter-fixes. Here, it surfaces as a `form-tool-failure` stuck flag until fixed. |
| H6 | S/A | Preamble in board-adapter-fixes. This epic's own steps run over MCP (backfill tool, imports) and inherit the T3 data home, so nothing here depends on it. |
| H7 | R | Three paths: an in-band `ownerAction` with the tab left open plus T3's needs-input push; the scheduler's OS notification; an optional `env:` webhook. |
| H8 | R | Slice A ships with a two-line slot-prompt edit (report `started`, `blocked`/`needs-answer`), so the main lane is covered on day one. |
| H9 | R | Event path (0 latency), 5-minute cron (worst case window + 5 min), backstop sweep on agent reads; `issues.dedupe_key`. The scheduler is confirmed running; making it persistent is user-layer work. |
| H10 | R | The real surface is the MCP Apps UI: inline reason strip; required at the tool layer; dead `updateGigStatusAction` deleted; the sync passes its note. |
| H11 | R | Three failing tests first; the rule is narrowed to "a retry fills NULL evidence, never replaces known evidence". |
| H12 | R | `submitted_precision` (`instant|day`), start of the local day in `profile.timezone`, no invented time; the cap counts on local-day overlap. |
| H13 | R | Measured: 61% unleveled (27 of 37 waiting) under the draft rules; 4% (2 of 37) with the LinkedIn assumption (owner Q3) plus `unleveled: drain-last`. |
| H14 | R | Reuse `withApplicationDimensions`, the platform registry and `platformForUrl`; `get_analytics_scoreboard`, `/applied` and `get_apply_tally` stay unchanged; no second mapping. |
| H15 | R | `rankKey` sits on origin/dev's existing hook and survives a reshaped WIP; only three named touch points wait for it; a fallback is stated (§4). |
| H16 | S | reverse-offer-outreach: unknown size is never auto-flagged ("size needed"); cooldowns and company caps apply. |
| H17 | R | Reasons carry labels, never numbers; `rate.atLeast` is redacted; app payloads carry labels only. |
| H18 | R | The parallel run is read-only: the new prompt calls only `list_apply_batch` and posts its would-apply list. No global dry run. |
| H19 | R/A | `record_board_worked` carries `tabUrl`, `listingsSeen` and `lastListingUrl`, shown as "agent-attested" (accepted: RULE 0 leaves no headless check). Reverse-offer replies go to the follow-on epic (DealFrame tab or Gmail OAuth classifier). |
| U1 | R | The owner answered Q1: the full-time gate floor is lowered to his P4 floor in slice B, as his own config edit through `propose_config_edit`, not a core or policy change. The level also protects P4 from eviction. The submit policy (mode, cap, kill switch, audit) is untouched; volume is bounded by level order, the daily target and employer caps (§4, §9). |
| U2 | R | Sendability is filtered before the sort; skip, never wait. |
| U3 | R | `apply.unleveled: drain-last` (default) or `hold`; unleveled items are listed with reasons and never silently held. |
| U4 | S | reverse-offer-outreach: the full-time application keeps its place and the offer is flagged after it is recorded; one open offer per company. |
| U5 | S | adjacent-role-fit: a deterministic description lift, `aiVerify` downgrade-only, the submit engine unchanged (it already reads the group tier). |
| U6 | R | Signed-in board: only an attested T3 visit counts; public board: headless ok plus `complete`; DealFrame API off the default path (follow-on). |
| U7 | R | Boundary drawn: this epic is slices 0, A-F plus the carve-out story `p0-pacing-pr` (slice F added by the owner on 2026-12-19, see R2-C1); four follow-on epics are chartered in §1. |
| C1 | R | Aligned with the recorded T3 decision: an MCP App, no `/boards` route, an optional text table on `/`. |
| C2 | R | Owner values moved to the git-ignored `docs/private/owner-values.md`; all four tracked docs scrubbed; `.gitignore` updated. |
| C3 | R | User-layer stories (prompts, watchdogs, TSV import, sync, scheduler unit) are tracked in the owner's internal tools repo; public stories carry no personal data. |
| C4 | R | Boards are added through `registerPlatform`/`Config.platformAliases` with no core edit; hard-red domains are owner config (adjacent-role-fit). |
| P1 | R | Data layer and `ui://` resources are surface-neutral and ship unchanged in the plugin epic; nothing is rebuilt. |
| P2 | R | Touched: `t3/gigradar-plugin.json` `apps`, `docs/mcp-setup.md`, `annotations.test.ts`, `docs/t3-integration.md`. Not touched: `next.config.js`, `public/pantheon-web-plugin.json` (no route). |
| P3 | A | The interim keeps the script, with `started`/`check_submit`/`record_application`. The target is `t3_apply_start` plus the core LinkedIn driver once proven; the first live proof gates the switch. |
| P4 | R | Relations stated: level vs tier/band/bucket/score (glossary); `source_runs` follows `tracker_runs`, `scan_cycles` stays cycle-level, `adapter_runs` is untouched; outreach pairs go to the follow-on epic; no second policy engine. |
| P5 | R | `engagement.types: EngagementType[]` plus `unknownType`; contract-to-hire is listed explicitly by whoever wants it. |

## Grill resolution — round 2

R = resolved by a stated decision (§10 unless noted); A = accepted with justification; S = split to a named story or epic.

| ID | Status | Resolution |
|---|---|---|
| R2-V1 | R | One stored list: `stuck | reopened | owner-cleared | refused | submitted | abandoned`. No row displays as `stuck`; `asked` is client-only (§10.1). |
| R2-V2 | R | Brief = what is due from the owner next; report = what happened on a day. One stuck detector feeds both; skills map questions to tools (§10.8). |
| R2-V3 | R | One shared cap per employer, levels rank siblings only; "open" = applied/screen/interview in window, plus live reservations and slot-holding stuck rows (§10.7). |
| R2-V4 | R | The target counts recorded submissions plus live reservations; blocked, needs-answer and abandoned attempts release their reservation (§10.6). |
| R2-H1 | R | Full from/to table with actor, tool and guard, including refused, lapse, auto-abandon and Undo; illegal moves listed (§10.1). |
| R2-H2 | R | Owner-cleared records `actor: owner-app` (the owner's own **I cleared it**, under T3 consent) or `actor: agent` with an observation note (§10.1, row 3). |
| R2-H3 | R | `holder` plus `lease_until` (core default 30 min, renewable); claims, batches and other lanes skip or are refused while the lease is valid (§10.1). |
| R2-H4 | R | A lapsed lease returns the row to `stuck`; auto-abandon on posting closed or after `stuckAutoAbandonDays`; a dead `tab_url` falls back to the gig's apply URL (§10.1, §10.2). |
| R2-H5 | R | Abandon is in auto-resolve: issue resolved, queue item `done`, older evidence ignored, gig status unchanged unless also-ignore; Undo reverses (§10.1). |
| R2-H6 | R | Real key `UNIQUE(gig_key, episode_started_at)`; a recorded application resolves only an episode it postdates, with `resolved_by` kept (§10.1). |
| R2-H7 | R | The time-window check is paused while a row is open; only explicit blocked or needs-answer reports count as newer (§10.1). |
| R2-H8 | R | Reuse the tab as is (no reload); open `tab_url` only with no tab; no Copy link; a no-session banner; `/` shows only the Open in T3 link (§10.2). |
| R2-H9 | R | The chat message carries ids only (tested); third-party text is returned only in `thirdPartyText` fields marked as data (§10.2). |
| R2-H10 | R | Bounds on value and reset, a recent-attempt cross-check, rejected observations kept as evidence, a warning issue on every closure, `clear_platform_limit` (§10.3). |
| R2-H11 | R | Browser lanes only; headless 429/403, fetch errors and status codes without notice text are refused (§10.3). |
| R2-H12 | R | `window: day | week | month`; the built-in default joins the minimum only when the owner set no value; discovered values expire after 30 days, hits at reset (§10.3, §10.5). |
| R2-H13 | R | The full minimum: kill switch, mode, `AutoFireRule.dailyCap` or `resolveSubmitDailyCap` with overrides, platform budget, target, employer caps. The policy binds the engine; it is advisory for browser lanes through `check_submit` (§10.5). |
| R2-H14 | R | Enforced by `apply_reservations` through `reserve_apply_slots` and the core claim, in one transaction; zero overshoot across reserving lanes (§10.6). |
| R2-H15 | R | Level then `fitScore`; no levels means `fitScore` exactly as today; unleveled siblings rank last; holdback thresholds stay on `fitScore` within a level (§10.7). |
| R2-H16 | R | Agencies are not capped across postings; no company means no cap; reason text comes from the binding cause, including the late higher-level arrival (§10.7). |
| R2-H17 | R | Day-close snapshots in `daily_report_snapshots`; reconstruction from durable records is marked as such; the parity test compares snapshot and reconstruction (§10.8). |
| R2-H18 | R | Application stages and inbox follow-ups from the Gmail OAuth classifier or recorded outcomes; a day with no mail sync is marked partial (§10.8). |
| R2-H19 | R | Owner-dependent rows are marked manual (owner) with screenshot or episode-id evidence; automated fixtures cover the flow; manual rows gate only slice E (§10.9). |
| R2-U1 | R | New `refused` state: the tab is kept and the lease released, the card names the cause, and the item returns to owner-cleared after a passing re-check (§10.1, rows 6-7). |
| R2-U2 | R | One clock per limit type (table in §10.4); the binding limit is recorded at refusal time in `apply_hold_events`. |
| R2-U3 | R | One daily total filled in level order (spill-down is automatic); per-level values are ceilings only; work-together submits are exempt from the target check only (§10.6). |
| R2-U4 | R | No default employer cap unless the owner sets one; labelled "your default" beside evidenced preset caps (§10.7). |
| R2-U5 | R | A stuck top role holds its slot only while leased or younger than `stuckSlotHoldHours`; abandon releases it at once (§10.7). |
| R2-U6 | R | Slice A ships as A1 (plain flags and ledger fixes) and A2 (work-together); the ledger story ships with slice D (§10.9). |
| R2-U7 | R | The report shows the open day "in progress"; the daily report is the view to read once a day, Today the one for right now; the other two are agent read tools (§10.8). |
| R2-C1 | R | Slice F is inside the boundary, plus `p0-pacing-pr`; the U7 row is amended; scale is already Large in §8. |
| R2-C2 | R | Plan-audit added to `f-platform-limits-ledger`, `f-platform-limits-enforced`, `f-daily-target`, `f-employer-caps-by-level` and `a-stuck-work-together`, and recorded in the cycle-state escalations (§10.9). |
| R2-P1 | R | Ship defined per slice: B and F after `p0-pacing-pr`; E when its core story merges and its user-layer gates are recorded in the internal tools repo. The pacing PR owner: the dispatcher assigns it; carve-out story `p0-pacing-pr` added (§10.9). |
| R2-P2 | R | Precedence for "who may act": `stuck_work`, then `apply_queue`, then `needs_answer`, then `issues`; terminal transitions write through in one transaction (§10.1). |
