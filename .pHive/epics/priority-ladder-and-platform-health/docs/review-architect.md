REVIEW: architect
VERDICT: flag

COMMENTS:

The direction is sound: a generic level evaluator, an ordering key, ledger fixes, per-source run
history and stuck flags all belong in core, and every owner number can stay in config. The draft
can't go to stories as written, though. It builds its main surface as a Next route that a T3 plugin
can't render. It reinvents a platform registry that already exists. It leaves 61% of today's queue
with no level. And it commits owner data to a tracked folder. The decisions below settle the
grill's tensions. Every claim was checked against origin/dev at `8891b96c` in this worktree, the
pacing work in progress (WIP) in the main checkout's dirty tree, and T3 Code `main` at `286eeea19f`.
This review quotes no owner thresholds or names on purpose (see (i)).

Two facts the draft and the grill both missed change several answers:

1. **The core already has a platform registry.** `src/lib/accounts/platforms.ts` has
   `PlatformDescriptor {id, sourceIds, trackerIds, signInUrl, ...}`, `BUILTIN_PLATFORMS` (which
   already maps `linkedin-feed` to `linkedin`), `platformForSource()`, `platformForTracker()`, and
   `registerPlatform()` for the user layer. Apply-side ids come from `platformForUrl()`
   (`src/lib/apply/queue.ts:455`). The proposed `board-registry.ts` would be a third mapping.
2. **The scheduler runs on the host.** `gigradar-scheduler.service` is active. It is a transient
   systemd-run unit, so it does not survive a reboot. Its wrapper does not set
   `GIGRADAR_DISABLE_NOTIFICATIONS`. `scheduled_apply_runs` is empty only because `dailyDrainTime`
   is unset. That answers H9's "unproven".

Also found: `src/mcp/apps/ui/app.js:701-705` and `:741-754` render only the shortlist, gig, draft
and weekly-review screens. `open_today` and `open_engagements` (`register.ts:178-262`) fall through
to `renderShortlist()` with data of the wrong shape. Any new app needs a per-screen renderer table
first. That is a one-story prerequisite.

---

### (a) Board-health and platform charts: MCP App plus MCP tool. No Next route.

**Decision.** `getBoardHealth(day, opts)` and the chart series are pure functions in
`src/lib/status/board-health.ts`. Two MCP tools sit on top:
- `get_board_health`: read-only data, for agents.
- `open_board_health`: a read-only `registerAppTool` whose `_meta.ui.resourceUri` is
  `ui://gigradar/boards.html`.

Both are registered in `src/mcp/apps/register.ts`. The view goes in `src/mcp/apps/ui/app.js` as a
`boards` screen:
- The lights and the two bar charts are built with `document.createElementNS` SVG.
- Labels go in through `textContent` only.
- No chart dependency, and `csp.connectDomains: []` is unchanged.
- The view reads the T3 theme from `applyHostStyleVariables` (`app.js:728`).
- An app action that changes state (for example `record_board_worked`) goes through `callTool`,
  so T3's consent prompt covers it (`McpAppFrame.tsx:284-289`).

Add `open_board_health` to `t3/gigradar-plugin.json` `apps`, `docs/mcp-setup.md` and
`annotations.test.ts`.

**This is the one that survives the plugin epic.** T3 hosts MCP Apps as `ui://` resources in an
iframe with `sandbox="allow-scripts allow-forms"`, and all data comes through tool calls
(`McpAppFrame.tsx:270-330, 477-480`). A plugin ships those resources with the server and needs no
web server. A Next route needs `npm run start` running. It can only be framed by the Pantheon shell
(`next.config.js:37`). `docs/t3-integration.md` §"Decision in one paragraph" and its `/metrics` row
already rejected it.

**Rejected:**
- A `/boards` route plus Playwright: it deviates from the recorded decision, and #471's
  `?embed=janus` tab would have to be rebuilt for the plugin anyway.
- A visual reply drawn by the agent: the lights must look the same every day, and reasons must not
  be re-derived by an LLM.

**Fallback.** For the offline local page, a read-only text table on `/` that calls the same
`getBoardHealth()` is allowed. No charts there.

**#471.** Re-point its "embedded tab" goal at the MCP Apps. That is the dispatcher's call. It
should be recorded so #471 doesn't build a `?embed=janus` route in parallel.

### (b) Priority levels: `Config.apply.priorityLevels`. Do not extend rankBuckets.

**Where they live.** An ordered top-level array in `Config.apply` (`src/lib/types.ts` and
`src/lib/config/schema.ts`).

**Why not rank buckets.** They are per group, display-oriented, and have no unit or OR. They use
`min ?? max` (`rank-bucket.ts:30-102`), they are confirmed per gig by `confirm_rank_bucket`, and 0
live gigs use them. Stretching them would change the semantics of a shipped tool. A per-group
level would also need a "best level wins" rule across groups. Document it as: tier = kind of role;
band = rate against the gate floor; rank bucket = shortlist grouping; level = apply order. Revisit
rank buckets in a later epic.

**Level shape** (zod, every field optional except `id` and `label`):
- `engagement: { types: EngagementType[], unknownType: "exclude" | "include" }`. It reuses
  `EngagementType` (`types.ts:29`), which answers P5. `contract-to-hire` is listed explicitly by
  whoever wants it.
- `rate: { atLeast: number, unit: "hour" | "year", compareAt: "min" | "upper-mid" | "max" }`,
  default `upper-mid`.
- `unbanded: "include" | "exclude"`.
- `titleKeywords`, `descriptionKeywords`, `groupIds`.

**Evaluator.** A pure `assignPriorityLevel(gig, config) -> { levelId | null, reasons[] }` in
`src/lib/matching/priority-level.ts`. The first match wins.

**Units.**
- Never cross-convert hour and year (the repo's posture in `gate.ts:422`).
- Convert month to hour only when `weeklyHours` is known (the existing `normalizeRate` rule).
- A rate in a different unit from the level's is "not comparable": that level doesn't match, with
  a reason, and evaluation moves on to the next level. It is not treated as unbanded.
- `compAnomaly.status === "flagged-unverified"` and recognized placeholder rates (see (h)) count
  as unbanded.

**Upper-mid** is defined once, as `bandPoint(rate, compareAt)` in `src/lib/apply/pay.ts`:
- with both ends: `min + 0.75 × (max − min)`;
- min only: `min`;
- max only: `max`.

It is the same point the owner asks for. The four existing helpers stay unchanged in this epic, so
the risk stays contained.

**Unknown type.** A new optional per-source `assumeEngagementType` in the source config. It is
used only by the level evaluator, never written to `gig.employmentType`, and the reason says
"assumed X (source default)". "Unknown type never reaches P1" still holds unless the owner assumes
a fractional type for a source.

**Unleveled.** New `apply.unleveled: "drain-last" | "hold"`, default `drain-last`. Unleveled items
are listed with their reasons and drained after every level, within budget. This answers U3: they
are never dropped and never silently held.

**Persistence.** `gigs.priority_level` and `gigs.priority_reasons` via `ensureColumn`, computed in
the runner next to tiers and recomputed by `save_config_section("apply")`. A `manual` override is
preserved on rescan, as with rank buckets.

**Reasons never carry numbers** (H17). For example: "clears P2's floor at the upper-mid of the
posted band" or "below P2's floor; P4 matched". This follows `privatePayPriority`'s rule that the
ordinal never leaves the claim (`pay.ts:33`). `get_config` and `propose_config_edit` redact
`rate.atLeast`.

**Share of the 897 queue-TSV rows that get a level.** These are approximate. Title inference is
generous, and P1's leadership keyword list isn't applied. 538 rows have no pay, 337 are yearly and
22 hourly. By state, 383 are skipped, 372 submitted, 96 closed, 19 draft and 18 queued.

| Rules | P1 | P2 | P3 | P4 | no level | waiting rows (draft + queued = 37) with no level |
|---|---|---|---|---|---|---|
| Draft's rules, upper-mid | 3% | 6% | <1% | 30% | **61%** | **27 of 37** |
| Plus a full-time assumption on the LinkedIn source | 3% | 6% | <1% | 87% | **4%** | **2 of 37** |

Sensitivity: by compare point, P2 holds 16 rows at min, 53 at upper-mid and 76 at max.

Without `assumeEngagementType` and `drain-last`, the cutover would stop the main lane (H13). With
both, the order holds and almost nothing falls through.

**U1 (floor).** The plan doesn't move the gate floor. Ordering and eviction use the level (see
(c)), so P4 items survive. Whether P4 may be auto-drafted or sent under `graduated` (which needs an
in-band rate, `autofire.ts:299-304`) is the owner's floor setting. Ask him as an owner question,
and state the default as "unchanged".

### (c) The ordering hook: a level key ahead of the WIP score. The WIP lands first.

**Decision.** The level is a separate lexicographic key, not a term added into
`scoreQueueCandidate`. The WIP mixes magic constants: `needsCheck → 1000`, below floor `→ -1000`,
`floorPriority × 100 + draftBonus 10 + weighted` (pacing.ts:358-413). Adding "level × K" there
couples every future weight change to the level ladder.

**Mechanism.** In `src/lib/store/apply-queue.ts`, `ClaimApplyItemInput` gains
`rankKey?: (gigKey, needsCheck, meta) => readonly number[]`, compared element by element. When it
is absent, `priority` and `DRAIN_ORDER` behave exactly as today. The key, built in
`src/lib/apply/queue.ts`, is `[needsCheck ? 1 : 0, floorBlocked ? 0 : 1, levelRank, score]`:
- `levelRank` is `levels.length − index`, with unleveled `0`.
- `score` is the WIP's `scoreQueueCandidate`, so draft, fit, pay and freshness order the items
  within a level.

This depends only on the hook that exists on origin/dev (`apply-queue.ts:235`). It survives the WIP
landing reshaped.

**U2.** Sendability is filtered before the sort: holds and `not_before` in SQL, company caps in the
claim loop, platform budget by the caller. A top-level item without a draft is still sendable. If
its driver needs an answer, it parks as `needs-answer` and the run moves on. The rule is to skip,
never wait.

**Three touch points that need the WIP**, so it lands as its own PR first (the dispatcher owns
that). The WIP is in the main checkout only: 35 dirty paths, with `pacing.ts` untracked.
1. `rescoreAndPruneApplyQueue` (pacing.ts:515-518): skip the `out-of-band` eviction for an item
   that holds a level. Red, closed, below-private-floor and stale rules still apply.
2. `runDailyApply` (daily-apply.ts): replace the platform-by-platform loop with an interleave.
   While any platform has slot budget, peek each platform's best key with a read-only
   `peekNextApplyItem` that shares the claim's SQL and sort. Then claim and drain one item on the
   winning platform (`drainApplyQueue({ max: 1, maxSubmitted: 1 })`). That costs
   O(platforms × queue) per claim, which is trivial at hundreds of rows.
3. The prune's description and `list_apply_queue`'s description text (`tools/apply.ts:~78`).

**The slot runs.** The new read-only `list_apply_batch(platform?, limit)` returns the next items in
key order plus each platform's remaining budget, and reserves nothing.

The rewritten slot prompts claim through `t3_apply_start`. Core already has the LinkedIn driver
(`engine/drivers/linkedin.ts`). That one change gives the claim lock, the start marker for (d), and
the `evaluateAutoFire()`/`attemptSubmit()` path, which answers P3. Until the driver is proven
live, the interim is: `list_apply_batch`, a new `report_browser_apply status:"started"` before the
script runs, then `check_submit` and `record_application`.

**H18.** A prompt dry run means the new prompt calls only `list_apply_batch`, which is read-only,
and writes its would-apply list to the thread. No global `submitPolicy.dryRun`.

### (d) Stuck-application detection

- **States** (V5). There is no new queue state. `report_browser_apply` gains `status: "blocked"`
  with `reason: captcha | sign-in | verification | form-tool-failure | page-error | other`, a
  `detail` and a `tabUrl`, plus `status: "started"` (see (c)). A stuck item is a derived view, not
  a stored state.
- **Pure detector.** `listStuckApplications(now, cfg)` in `src/lib/apply/stuck.ts` unions:
  - browser reports `blocked` or `needs-answer` with no later terminal report;
  - `apply_attempts` or `started` reports with no terminal outcome after
    `apply.stuckAfterMinutes` (default 20);
  - T3 relay sessions stopped by the existing 10-minute unstepped timeout (`t3-relay.ts`);
  - `parked` queue items whose `last_status` is `needs-answer`.
- **Triggers and latency.**
  1. Event path: `report_browser_apply` (blocked or needs-answer) and `t3_apply_step` (needs-human
     outcome) raise in the same call, so latency is 0.
  2. Time path: a 5-minute `Cron` in `src/scheduler/index.ts`, next to the keepalive. Worst case is
     `stuckAfterMinutes + 5`.
  3. Backstop: `get_status_summary`, `list_issues`, `open_today` and `list_apply_batch` run the same
     idempotent sweep. If the scheduler is down, the next agent call surfaces it.
- **Per-gig dedupe.** `issues` gains a `dedupe_key TEXT` via `ensureColumn`, and `raiseIssue`
  accepts an optional `dedupeKey` (`stuck:<gigKey>`). The default stays `(source, title)`
  (`issues.ts:60`). The issue resolves itself when a terminal report, `record_application` or an
  ignore with a reason lands for that gig.
- **Ranking.** Severity stays `error`. `listIssues` and "Needs you" sort
  `context.kind === "stuck-application"` first. That is a sort rule, not a new severity, so there's
  no CHECK-constraint rebuild on a STRICT table (`schema.ts:651`).
- **Reaching the owner when the MCP entry sets `GIGRADAR_DISABLE_NOTIFICATIONS=1`.** That flag only
  silences OS notifications from the MCP process (`desktop.ts:61-67`). Three paths still reach the
  owner:
  1. **In-band (primary, T3-native, survives the plugin epic).** The tool result carries an
     `ownerAction` block. The `gigradar-apply` skill and the slot prompts must leave the blocked
     tab open in front of the owner (`preview_open open:true`; RULE 0), then end the turn with a
     question. T3's mobile "needs input" notification is the push.
  2. **Scheduler sweep.** It runs without the flag and raises an OS notification on the host.
  3. **Optional `Config.notify.webhookUrl: "env:VAR"` sink**, called by `raiseIssue` for `error`
     severity whatever the desktop flag says. It can be pointed at a T3 webhook or a push relay.
     It stores only an `env:` reference and is resolved only in the sending process.

  The time path depends on the scheduler unit surviving a reboot. Making that unit persistent is
  user-layer work.

### (e) `discovery_board` / `apply_platforms` and the backfill

- **Vocabulary** (answers V2 and C4). `discovery_board` is a `PlatformDescriptor.id`, or
  `unknown`. `apply_platforms` uses `platformForUrl()` ids (the same as `apply_queue.platform` and
  `apply_attempts.platform`). `PlatformDescriptor` gains `aliases?: string[]` and `hosts?: string[]`
  (for example `a.team`, `fractionaljobs.io`). Owner-private aliases go in through `registerPlatform()`
  from the user layer, or through a small `Config.platformAliases` that is applied at registry load.
  Adding a board never needs a core edit.
- **Columns.** Add these to `applications` via `ensureColumn` and to `schema.ts`:
  - `discovery_board TEXT`;
  - `apply_platforms TEXT` (a JSON array, entry hop first, for example
    `["talenthop","greenhouse"]`; queried with `json_each`, which is fine at this size);
  - `tags_provenance TEXT CHECK IN ('recorded','backfill-channel','backfill-url','backfill-source','unknown')`.

  `channel` is left untouched as raw evidence. `recordApplication` and `import_applications` set the
  columns from explicit arguments first, then derive them.
- **Synthetic sources.**
  - `linkedin-feed` maps to `linkedin` (already in the registry).
  - `tracker:<id>` maps through `platformForTracker`.
  - `applied-<x>` gives apply platform `<x>` and discovery `unknown`.
  - `email-alerts` gives discovery `unknown`, unless the alert parser recorded the board.
  - `import` gives `unknown`.
  - For `a>b` and `a/b`, `a` is the discovery hop when it resolves to a board and `b` is the apply
    hop.
- **Backfill.** A pure `deriveApplicationTags(row, gig)` plus an MCP tool
  `backfill_application_tags({ dryRun = true })`. It is a write tool and idempotent. It fills only
  NULL columns, never overwrites recorded values, and returns counts by provenance. It runs through
  MCP, not a CLI, so it uses the T3 entry's `XDG_DATA_HOME` and avoids H6. Fixtures are anonymized
  versions of every live channel shape. The chart shows `unknown` as its own bar.
- **Health history.** A `source_runs` table modeled on `tracker_runs`:
  - `source_id`, `cycle_id`, `ran_at`;
  - `outcome ok | partial | headless-blocked | needs-sign-in | failed`;
  - `fetched`, `new`, `passed`;
  - `complete INTEGER NULL`, where the source says whether it read every page, and NULL means it
    can't tell;
  - `error_class`.

  It is written by the runner for the scheduler and for `run_scan`. `record_board_worked` takes
  evidence: `tabUrl`, `listingsSeen`, `lastListingUrl`. It is shown as "agent-attested".
- **Health light rules** (U6, V4).
  - A board with `signInUrl`, or a source with `auth != none`: only an attested T3-tab visit
    counts toward green. A headless success or failure says nothing.
  - A public board: a headless `ok` with `complete = 1` counts.
  - "Fully worked" means `complete != 0`, and zero open coverage gigs, where an open coverage gig
    is one with status `new`, not unavailable, holding a level (or green when no levels are
    configured), and not deduped against an application.
  - `complete = NULL` can be "worked", never "fully worked". That is the fix for the whole class
    of bugs H2 belongs to.

### (f) Adjacent roles: `redScope` versus aiVerify's downgrade-only rule

- `RoleAreaConfig.redScope: "title" | "title-then-description"`, default `title`, so existing
  configs behave exactly as before.
- Under `title-then-description`, a red title hit becomes YELLOW, with the reason
  "red title keyword; description decides". A deterministic description pass then runs: the
  group's `keywords` found in the description alone, counted against
  `roleArea.adjacentMinDescriptionHits` (default 2). If it clears, the tier is GREEN, with the hits
  as reasons.
- `roleArea.hardRedKeywords` (config, empty by default; the domain list is owner content, which
  answers C4) still stops on the title.
- **aiVerify stays downgrade-only** (`runner.ts:400-409`). On a softened yellow it may add its
  verdict as a reason. It never lifts the tier.

**Rationale (U5).** Tier feeds `graduated` and `auto` submission. A tier that depends on an LLM,
and on `AI_VERIFY_CAP` scan order, would make two identical gigs send differently, and it can't
be reproduced in the apply evals. A deterministic lift keeps submission inputs explainable.

**Downstream.** `evaluateAutoFire` already resolves the winning group's own tier
(`autofire.ts:218-245`), so the submit engine doesn't change. Only the two draft guards change:
they read the best group tier instead of the flat tier (`runner.ts:603` and `:686`; reuse WIP
`bestGroupTier`). That is a matching change made through the owner's group config, not a policy
change.

**Rejected:** a symmetric AI lift (the draft's plan), and lifting on a single description hit
(too noisy).

### (g) Reverse offers

**Data model.**
- `companies` (`src/lib/store/people.ts:25`, already keyed, with `kind company|agency`) gains
  `size_band TEXT` (`1-10 | 11-50 | 51-200 | 201-1000 | 1001+ | unknown`) and
  `size_evidence_url TEXT`.
- A new `outreach_candidates` table:
  - `id`, `company_id` (references `companies`), `gig_key` (references `gigs`);
  - `kind` (`reverse-offer`);
  - `status flagged | drafted | approved | sent | replied | declined | closed`;
  - `pitch_draft`, `evidence_url`, `funnel_batch_id NULL`, timestamps;
  - `UNIQUE(company_id, kind)` within an open window.
- Company-level, person-less, and not tied to an application. Neither `warm_leads` (person
  required) nor `networking_opportunities` (application required) fits. When a contact person is
  found, it links to `people`, not the reverse.
- `funnel_batches` and `funnel_outcomes` (`store/funnel.ts`) stay the record for any adapter send.
  `funnel_batch_id` joins them.

**Candidate rule.** A pure `flagReverseOffer(gig, company, cfg.outreach.reverseOffer)`:
- `unknown` size is labeled and **not** auto-flagged. It's listed as "size needed". That answers
  H16: without it every unbanded full-time gig floods the lane.
- Per-company cooldown, and the shared `companyCaps`.

**Sending policy** (P4).
- There is no second policy engine. Sending is always gated by an explicit
  `approve_reverse_offer`. The owner picks any wider mode after the positioning call.
- An advisory `check_reverse_offer` returns refused when `autoFire.killSwitch` is on. It logs to
  `autofire_decisions` through a new optional `channel` column (`reverse-offer`).

**U4 default.** The full-time application keeps its place in level order. The reverse offer is
flagged only after that application is recorded, or once the item has left the queue. One open
offer per company.

**RULE 0 for DealFrame.** The lane works only in the owner's visible T3 tab:
- The agent opens DealFrame with `preview_open open:true` and builds and launches the sequence
  there.
- `record_reverse_offer_sent` requires the sequence URL as evidence.
- A sign-in or verification wall leaves that tab open for the owner, and a `blocked` issue is
  raised through (d).
- Replies come from the DealFrame inbox read in the same tab, or from the Gmail OAuth mail
  classifier (`list_inbox_mail`). An API connection is not a headless browser, so it is allowed.

**PANT-2986.** Keep the CRM-agnostic `FunnelAdapter` interface and the `funnel_*` tables. Take the
DealFrame API adapter off the default registration and out of skills and docs. Its two consent
codes need an interactive terminal, it was never run live, and the owner wants the browser.
File a retirement story to run after the positioning call. The adapter's code is not deleted in
this epic.

### (h) Board-lane bugs: where each fix goes

| Bug | Fix site | Note |
|---|---|---|
| `check_submit` non-green block and the `import:` side effect | `src/mcp/tools/drafts.ts:285-296`, plus a new non-inserting `resolveGigForApplicationUrls()` next to `gigForApplicationUrls` (`applications.ts:~680`) | A check must not create gigs. For an unknown URL, build a transient `Gig` from the arguments (title, company, optional description), run the same gate and tier through a shared `assessGig()` (extracted from the runner), and evaluate against it. Insert only in `record_application`. The non-green block itself is the owner's `graduated` policy and stays. The fix makes the tier real (today an import is untiered, so it reads "tier unset"), and the `fit` and `policy` split (#475) already tells the agent which half failed. |
| fractionalfinders reads page 1 only | `src/lib/sources/fractionalfinders.ts` (`JOBS_URL` single fetch, :182) | Follow pagination until it runs out, with a page cap like braintrust's `MAX_PAGES_PER_ROLE`. Report `complete` to `source_runs`. |
| Fractionus placeholder rates | The source first: `fractionus.ts` `parseStatusAndRate` (:270) drops a recognized placeholder, leaving the rate unset. Generic net: `src/lib/matching/comp-anomaly.ts` gains an `implausible-low` trigger, and the gate and level evaluator already treat `flagged-unverified` as unknown | The placeholder pattern belongs to the board. Never fabricate a rate. Unknown is unbanded. |
| Non-tech imports score yellow at 0 | Extract `assessGig(gig, config)` from the runner's per-gig evaluation (`runner.ts:~350-420`). Call it from `gigForListing` and `gigForApplicationUrls` (`applications.ts:657-690`) and from the `import_*` tools. Title-only gigs carry `assessment: "title-only"` | Today an import never goes through the gate, so the "nothing matched" yellow (`tiering.ts:69`) means "never assessed". Level assignment skips title-only imports, which stay unleveled with that reason. |
| BambooHR single-select "select all" | Core apply engine. Add a `bamboohr` driver in `src/lib/apply/engine/drivers/`, using the shared `readQuestions`, with a fixture, where custom single-select or listbox controls read as `select`, not as a checkbox group. Also check `answers.ts:247` checkbox handling. Add a rule to the `gigradar-apply` skill for the browser lane | First check where the recorded `apply_attempts` row came from (engine or agent browser). Needs `npm run eval:apply`. |
| `sources:import` needs XDG env | `src/lib/store/path.ts` plus a shared CLI preamble used by `import-cli.ts` and any epic CLI. Print the resolved data directory. Add `--data-home` (the same as `t3:install`). Refuse to create a fresh empty store unless `--init` is passed | The epic's own steps use MCP tools (`import_source_snapshot`, the backfill tool), which inherit the T3 entry's `XDG_DATA_HOME`. |
| braintrust fetches only Engineering | Config first: `settings.roleIds` already widens the fetch (`braintrust.ts:31,162`). Core: accept `roleIds: "all"` (no role filter, the gate decides), and keep the default `[5]` for compatibility | Owner config, set through `propose_config_edit`. |
| axial gigs with no company | Keep `company` unset at the source (correct, `axialsearch.ts:36-45`). Add an optional `Gig.postedBy` (the agency) and register Axial as `kind: agency` in `companies`. Consumers with a null company: company caps skip with a reason, the draft says "confidential client (via agency)", and reverse offers are ineligible ("employer unknown") | `sameCompanyRole` already refuses an empty company (`dedupe.ts:278`). That is correct, and dedupe then falls to URL identity. |
| `update_gig_status` reason on the MCP Apps path | Server: `reason` required when `status === "ignored"` on `update_gig_status` and `bulk_update_gig_status` (`tools/gigs.ts:512-538`), with a clear error. UI: `app.js:272,283,357,417,446`: choosing Ignore opens an inline reason field (a select of common reasons plus free text) before the call. `window.prompt` isn't available, because T3's sandbox lacks `allow-modals` | `updateGigStatusAction` has no caller. Leave it, or delete it. Required at the tool layer only, not in store `setStatus`, so internal callers don't break. The user-layer sync passes its note. |
| `record_application` branches | `applications.ts:188-290`, covered by three failing tests first: (1) the sync sets `applied`, then records with a date only, then a later record with a confirmation and time, which today drops both through the retry branch (:216-231); (2) a record with no time after `setStatus applied` turns the observation time into a "known" date; (3) a date-only `submittedAt` becomes 00:00Z, which falls on the previous day in the owner's timezone | Fix: (a) the retry branch fills NULL fields (`confirmation`, `resume_used`, `answers_used`, `cover_letter_used`), never replacing known evidence. That narrows the `:217` rule rather than reversing it. (b) Add `submitted_precision TEXT CHECK IN ('instant','day') DEFAULT 'instant'`. A date-only value is stored as the start of that day in `profile.timezone` with `day` precision (no invented noon). A later instant on the same local day upgrades it. (c) Cap counting (`:714-722`) counts a day-precision row whenever its local day overlaps the window, so it never under-counts. |

**Scope (U7).** Five fixes go in this epic, because they block the cutover or its data:
- the `check_submit` side effect;
- the ignore reason;
- `record_application`;
- the import assessment;
- the XDG preamble.

The four adapter and engine fixes (fractionalfinders, Fractionus, braintrust, BambooHR) and the
axial `postedBy` work go in a sibling **board-lane fixes** epic. Reverse offers and `redScope`
each become their own epic: reverse offers after the positioning call, and `redScope`
coordinated with the config lane.

User-layer stories (slot prompts, watchdogs, the sync script, the TSV import, a persistent
scheduler unit) are tracked in the owner's internal tools repo, not in the public tracker (C3).

### (i) Privacy: what may live in committed `.pHive` docs

`.pHive/epics/` is committed on purpose (`.gitignore:61`). This folder already holds owner data:
- dollar thresholds and the retainer figure (design-discussion lines 15-17, 132-134, 147-149;
  research-brief 94, 161; research-raw 181);
- the owner's name and a third party's name (design-discussion 77, 111, 234; research-brief 5, 121;
  research-raw 182);
- host paths into his state directory.

The queue TSV's notes column also holds personal contact details. Never quote it.

**Rule.**
- **Allowed:** level ids (P1..Pn); relative terms ("the owner's P2 annual floor", "the
  retainer"); aggregate counts and shares; generic board names; code paths.
- **Not allowed:**
  - pay numbers, thresholds or the retainer;
  - names of the owner, contacts or companies he applied to;
  - phone numbers or emails;
  - state-directory paths (write `<state-dir>`);
  - quotes from his applications or notes.
- Owner-specific material goes in `.pHive/epics/<epic>/docs/private/`. Add that path to
  `.gitignore` before anything in this folder is committed.
- Scrub `design-discussion.md`, `research-brief.md` and `research-raw.md` before commit. The same
  rule applies to the story files filed on Multica and GitHub.

## Escalation Flags
- [major] security:plan-audit — Owner pay thresholds, the retainer figure, the owner's name and a third party's name sit in this tracked epic folder (OSS repo). They must be moved to an ignored `private/` folder and scrubbed before any commit or story filing. Persisted level reasons and MCP App payloads must stay free of numbers. — raised_by: architect
- [moderate] security:plan-audit — New external surfaces: an optional `Config.notify.webhookUrl` sink (`env:` reference, resolved only in the sending process), reverse-offer sends recorded from a signed-in CRM tab, and `check_submit` becoming side-effect free (its annotation and semantics change). — raised_by: architect
- [moderate] security:impl-audit — The `boards` MCP App view adds SVG built in the sandboxed app. Every label must go in through `textContent` or `createElementNS`, with no `innerHTML`. Every write action must go through a non-read-only tool, so T3's consent prompt applies. — raised_by: architect
- [minor] performance:audit — The interleaved `runDailyApply` peeks every platform's queue per claim, and `apply_platforms` analytics use `json_each`. Both are trivial at today's size. Record a baseline for the apply eval. — raised_by: architect
