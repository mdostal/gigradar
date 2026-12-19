# Grill Record — priority-ladder-and-platform-health

**Source draft:** `.pHive/epics/priority-ladder-and-platform-health/docs/design-discussion.md`
**CONTEXT.md substrate:** present
**inconsistency_risk_signals:** present (23 signals in `research-brief.md`)
**round_number:** 2
**unresolved_count:** 0
**Open by round:** round 1: 0 of 40 (all marked R, A or S in the draft's "Grill resolution" table); round 2: 0 of 34 (all marked R in the draft's "Grill resolution — round 2" table, decisions in §10)
**Generated:** 2026-12-19T15:47:14Z (round 2; round 1 was 2026-12-19T15:18:08Z)

Code was checked in this worktree (origin/dev at `8891b96c`). `src/lib/apply/pacing.ts` is not in
this worktree, so every claim about the pacing WIP is unverified here.

## Summary

The sections below this summary are the round-1 record, kept for reference. Round 2 is the block at the end.

- Vocabulary mismatches: 5 findings
- Hidden assumptions: 19 findings (6 of them are board-lane bugs the draft does not cover)
- Unresolved tensions: 7 findings
- Convention violations: 4 findings
- Posture mismatches: 5 findings

## Vocabulary mismatches

- **V1** — "the embedded T3 page" is used for a Next route rendered under `?embed=janus`, but those are two different surfaces in this repo.
  - Draft location: line 23 ("in the embedded T3 page"), lines 165-167 ("must render under `?embed=janus`"), line 269, line 281
  - Reference: `next.config.js:37` (`frame-ancestors 'self' http://shell.pantheon.localhost:8740`, the Pantheon shell only); `public/pantheon-web-plugin.json` (the Janus surface list); `docs/t3-integration.md` §"Decision in one paragraph" (T3's surface is the MCP server plus MCP Apps); `src/mcp/apps/register.ts:44-49` (six `ui://gigradar/*` apps)
  - Question for planner: which host is meant by "embedded T3 page": the Pantheon/Janus iframe, a T3 Code MCP App, or the tab GH #471 describes?

- **V2** — "board", "platform", "source" and "channel" gain new meanings on top of the existing ones. The draft adds `discovery_board`, `apply_platforms`, `Config.boards`, `board-registry`, `record_board_worked`, `get_board_health` and `source_runs` next to `get_source_health`, `apply_queue.platform`, `applications.channel` and the account-level "platform" of `get_platform_watch_plan` / `import_platform_capture`.
  - Draft location: lines 151-167
  - Reference: `.pHive/CONTEXT.md` (defines Source only); brief signal 3; `src/mcp/tools/accounts.ts:80-97`
  - Question for planner: health rows are written per source (`source_runs`) and read per board (`getBoardHealth`). What maps a source id to a board, and where do `linkedin-feed`, `email-alerts`, `applied-*` and `import` land?

- **V3** — the draft retires "ladder" at line 119, then uses it again as a settled term, and "priority" already names three other things.
  - Draft location: line 119 ("avoids both 'ladder'..."), lines 148, 249-251 ("the ladder gates the scheduled lanes", "ladder order"), line 138 ("level index dominates")
  - Reference: `ClaimApplyItemInput.priority` (`apply-queue.ts:235`), WIP `scoreQueueCandidate` priority, CONTEXT.md "Profile — roles (priority order)", `submitPolicy` per-tier overrides; brief signals 1-2
  - Question for planner: what single term do config, MCP output, UI and docs use, and how does a reader tell a level from a queue priority and from a tier?

- **V4** — "fully worked" and "fit" have no fixed definition. Line 24 makes "fully worked" something a board "can say"; lines 159-160 make it "zero open fit gigs". "Fit" is not defined (tier green, holds a level, in-band, or passes the gate), and slices B and D both change what counts.
  - Draft location: lines 24, 159-160
  - Reference: research-raw line 153 used `status=new & tier green & band != out-of-band`
  - Question for planner: which exact predicate is "fit" for coverage, and does it move when P4 becomes in-band or a red title becomes yellow?

- **V5** — the stuck vocabulary overlaps existing states. The draft adds `blocked` with a reason enum beside `parked` (apply_queue), `needs-answer`, and `tracker_runs`' `needs-sign-in` / `needs-human`. "High-priority flag" has no matching severity; `issues.severity` is `warning | error` only.
  - Draft location: lines 25, 103-109
  - Reference: `src/lib/store/schema.ts:651`; `src/mcp/tools/apply.ts:124-136`
  - Question for planner: is `blocked` a new state or a reason on an existing one, and what makes a stuck issue rank above every other `error` issue?

## Hidden assumptions

Findings H1-H6 are the board-lane bugs the draft does not mention at all. The draft's bug scope is "two ledger bugs" (lines 26, 80).

- **H1** — `check_submit` blocking non-green gigs and creating `import:` gigs is not in the draft.
  - Draft location: absent; nearest is line 91 ("auto-fire needs green") and line 176 ("Downstream gates read the group's own tier")
  - Why this matters: `checkSubmit` returns `allowed` only when `decision.fired` (`src/mcp/tools/drafts.ts:321`), and `tierFitProblems` fails any non-green gig in graduated mode (`autofire.ts:298`). Under `redScope`, an adjacent role is yellow until an AI lift, so it stays blocked. `checkSubmit` also calls `gigForApplicationUrls` (`drafts.ts:288`), which creates a gig under source `import` (`applications.ts:671`) during what the tool calls a check. The rewritten slot prompts would hit both.
  - Question for planner: is this fix in this epic, and which slice owns it?

- **H2** — the fractionalfinders source reading page 1 of 7 is not in the draft.
  - Draft location: absent; lines 159-163 define green as "fully worked"
  - Why this matters: `src/lib/sources/fractionalfinders.ts` fetches one `JOBS_URL` with no pagination. Research-raw line 153 shows 0 open fit gigs for it, so the proposed light would read green and "fully worked" on a board that is six-sevenths unread.
  - Question for planner: is the pagination fix in scope, and how does the health light tell "fully worked" from "partly read"?

- **H3** — placeholder Fractionus rates failing the floor are not in the draft.
  - Draft location: absent; lines 121-122 define a rate test and an `unbanded` switch
  - Why this matters: a placeholder rate is a present-but-false rate, not an unbanded gig. `parseStatusAndRate` (`fractionus.ts:270-289`) stores it, so the level rate test would place or exclude the gig on a number that means nothing.
  - Question for planner: where is a placeholder rate recognized (source, gate or level evaluator), and is that in this epic?

- **H4** — non-tech imports scoring yellow at 0 are not in the draft.
  - Draft location: absent; lines 123-128 assign levels to every gig
  - Why this matters: gigs under source `import` (and 553 applications on `linkedin-feed`) would get a level and an order from a tier and score the lanes already found to be wrong.
  - Question for planner: is the scoring fix in scope, and does level assignment run on `import` gigs before it lands?

- **H5** — the BambooHR single-select "select all" bug is not in the draft.
  - Draft location: absent; line 104 adds a `form-tool-failure` reason
  - Why this matters: there is no BambooHR driver (`src/lib/apply/engine/drivers/`), only the generic form engine. As drafted, the bug would be flagged as stuck each time and never fixed.
  - Question for planner: is the form-engine fix in this epic or another, and who owns it?

- **H6** — `sources:import` needing XDG env is not in the draft.
  - Draft location: absent
  - Why this matters: `src/lib/sources/import-cli.ts` calls `loadConfig()` on default paths. Only the T3 MCP entry sets `XDG_DATA_HOME` (`docs/t3-integration.md` §"GigRadar as a T3 plugin"). The backfill, the TSV import and the slot prompts would run into the same wrong-store risk from a CLI.
  - Question for planner: is this fix in scope, and do the epic's own CLI steps depend on it?

- **H7** — the draft assumes the "existing notification path" reaches the owner.
  - Draft location: lines 109-110 ("fires through the existing notification path, so the owner hears about it without opening anything"), line 255
  - Why this matters: `raiseIssue` notifies through `sendDesktopNotification` (`src/lib/notify/issues.ts:95`). The T3 MCP entry sets `GIGRADAR_DISABLE_NOTIFICATIONS=1` (`src/lib/t3/plugin.ts:12`), and stuck reports arrive through that MCP process. On that path nothing fires.
  - Question for planner: in which process is the stuck issue raised, and what actually tells the owner when it is the MCP server?

- **H8** — the draft assumes a "started" signal exists for the main apply lane, and calls slice A dependency-free.
  - Draft location: lines 103, 107-108 ("`t3_apply_start` sessions with no submit"), line 302 ("Slice A could ship this week on its own")
  - Why this matters: the slot runs use a LinkedIn Easy Apply script, not `t3_apply_start` (draft lines 38-39; brief open question 5, still open). Until the slot prompts change, which is slice B, the lane that sends most applications leaves no start marker and no `blocked` report.
  - Question for planner: what does slice A detect for the slot-run lane on the day it ships?

- **H9** — the draft does not say what runs `listStuckApplications()`, and its dedupe claim does not match the store.
  - Draft location: lines 105-109 ("deduped per gig", "sorts to the top of 'Needs you'")
  - Why this matters: a time-window check needs a running process; `scheduled_apply_runs` has 0 rows on the owner's host, so the scheduler's presence there is unproven. Issue dedupe is on `(source, title)` (`issues.ts:60`), not on a gig key. "At once" has no stated latency.
  - Question for planner: what triggers the check, how often, and what is the worst-case delay between a stall and the flag?

- **H10** — the draft names the wrong surface for reasonless ignores.
  - Draft location: lines 80-82, 112-113 ("add it to `updateGigStatusAction` and the fallback UI")
  - Why this matters: `updateGigStatusAction` has no caller in `src/app` (definition and comments only), and the fallback page's gigs are read-only (ARCHITECTURE.md §706-740). The surface that sends no reason is the MCP Apps UI: `src/mcp/apps/ui/app.js:272` and `:283` call `bulk_update_gig_status` and `update_gig_status` with `{keys|key, status}`. A required reason would break those buttons.
  - Question for planner: which surfaces send an ignore today, and what does each do once the reason is required?

- **H11** — the `record_application` mechanism is stated as "likely" and the fix covers one branch.
  - Draft location: lines 82-86, 114-116
  - Why this matters: `recordApplication` also keeps an older time on the insert path (`effectiveDate = existing?.submitted_at ?? draft?.submitted_at ?? submittedAt`, `applications.ts:243`), and the code comment at `:217` says "A retry never rewrites the evidence" as a deliberate rule. The proposed fix reverses that rule for confirmation and time.
  - Question for planner: which path reproduces the loss in a failing test, and does the "retry never rewrites evidence" rule stay, change or get scoped?

- **H12** — "local-day noon with `date_known` partial" assumes a column shape and a timezone that do not exist.
  - Draft location: line 116
  - Why this matters: `date_known` is 0 or 1, and `countRecentApplications` counts only `date_known = 1` toward the daily cap (`applications.ts:714-722`). A synthetic noon is an invented time, which sits against the brief's "unknown fields stay unknown" rule. "Local" has no stated source.
  - Question for planner: how does a date-only application count toward the 24-hour cap, and whose timezone is "local"?

- **H13** — the draft does not say how many of the 897 TSV rows get a level.
  - Draft location: lines 144-146, 250 ("no level means not auto-drained")
  - Why this matters: 84% of gigs have no engagement type and 65% no rate (line 54). If most imported LinkedIn rows land in "no level", the main daily lane stops sending, which is the opposite of the owner's goal.
  - Question for planner: what share of the live queue gets a level under the proposed rules, and what happens to the rest on cutover day?

- **H14** — "health has no history to stand on" leaves out analytics and capture surfaces that already exist.
  - Draft location: lines 70-72, 96-97, 151-167
  - Why this matters: `get_analytics_scoreboard` (`src/mcp/tools/analytics.ts`) already reports velocity "stacked by platform family" and channel mix drift. `/applied` shows a tally by day and platform, and `get_apply_tally`, `get_metrics`, `check_board_setup` and `list_platform_captures` exist. None appear in the draft, the brief or the raw research. A second platform mapping beside `canonicalBoard` is likely.
  - Question for planner: which of these does the new chart and registry reuse, replace or sit beside?

- **H15** — slice B's design is written against function names in an uncommitted tree.
  - Draft location: lines 44-48, 138-141, 190-192
  - Why this matters: `scoreQueueCandidate`, `rescoreAndPruneApplyQueue` and `ApplyRankingConfig` are not in this worktree. The WIP's owner and date are an open question (line 268), and the fallback ("vendor its pieces" or "the existing `priority` hook only") is deferred to a later gate.
  - Question for planner: which parts of slice B hold if the WIP lands reshaped, and what is the story set under the `priority`-hook fallback?

- **H16** — company size has no data source, and unknown size is kept as a candidate.
  - Draft location: lines 181-182, 253-254
  - Why this matters: no size field exists anywhere (brief §2). With "unknown size kept and labeled", nearly every P4 full-time gig becomes an outreach candidate; 416 gigs sit in that pay range (line 204).
  - Question for planner: how many candidates does the rule produce on live data, and what keeps the lane from becoming the mass spread the owner does not want?

- **H17** — persisted level reasons may carry the private thresholds.
  - Draft location: lines 128, 201, 218-220
  - Why this matters: the draft redacts `rate.atLeast` in `get_config` and `propose_config_edit`, but `priority_level` reasons are stored on `gigs` and shown `explain_gate`-style. A reason that prints the gig's rate next to the level threshold exposes the floor through `list_gigs`, `get_gig` and MCP Apps.
  - Question for planner: what do reasons say, and which read paths return them?

- **H18** — "the new one in dry-run" assumes a dry run that exists for prompts.
  - Draft location: lines 195-197, 290
  - Why this matters: the only dry run in core is `submitPolicy.dryRun`, which is global and would stop the old prompt's real applications too. A prompt-level dry run is untested prose. The draft also does not say whether the rewritten slot prompts call `check_submit` and `record_application`.
  - Question for planner: what mechanism makes the new prompt list without sending while the old one still sends?

- **H19** — two signals rest on an agent's own word with no stated evidence.
  - Draft location: lines 158-159 (`record_board_worked`), lines 178, 184, 252-253 (`replied`, "the agent saw the sequence launch")
  - Why this matters: a board turns green because an agent says it visited. The `replied` status has no stated source; if it is Gmail, RULE 0 covers how that mailbox is read, and the draft never mentions Gmail.
  - Question for planner: what evidence does a "worked" visit carry, and where does a reply to a reverse offer get detected?

## Unresolved tensions

- **U1** — the full-time floor moves from the live full-time gate floor down to the owner's P4 floor as "settled, not asked", while the draft says the submit policy is untouched.
  - Draft location: lines 59-61, 147-149, 238-239, 250-251
  - Tension: `minRate` drives the gate and the match band for every full-time gig, and in-band is a condition of graduated and auto submission (`autofire.ts:299-304`). Lowering it changes what gigradar may send, by a route other than the owner's policy setting.
  - Question for planner: is the floor change the owner's call or the plan's, and is there a way for P4 to be draftable without moving the gate floor?

- **U2** — the level "dominates draft, fit, pay and freshness", but a slot can only send what has a draft and budget.
  - Draft location: lines 138-141
  - Tension: today's order puts drafted items first (`DRAIN_ORDER`, `apply-queue.ts:42`). A top-level item with no draft, a company cap or a rate-limited platform sits ahead of sendable work.
  - Question for planner: when the best-level item cannot be sent now, does the slot wait, skip or drop down a level?

- **U3** — "no level means not auto-drained" sits against "nothing is silently dropped" and against daily applications.
  - Draft location: lines 124-125, 139-140, 250
  - Tension: the draft protects leveled items from eviction but says nothing about queued items with no level. They are neither drained nor evicted.
  - Question for planner: what is the lifecycle of a no-level queue item, and where does the owner see the pile?

- **U4** — the same P4 gig is both an application target and a reverse-offer candidate.
  - Draft location: lines 18-21, 134, 177-186
  - Tension: the draft never says whether a flagged company still gets the full-time application, in which order, or whether one blocks the other.
  - Question for planner: for one P4 role, which goes first, and can both go to the same company?

- **U5** — the `redScope` lift makes an LLM verdict a route to green, and green is a submission condition.
  - Draft location: lines 172-177, 215-216, 238-239
  - Tension: "downstream gates read the group's own tier where the flat tier blocks today" changes what `evaluateAutoFire` accepts. Gigs past `AI_VERIFY_CAP` stay yellow and blocked, so two like gigs get different outcomes by scan order.
  - Question for planner: which gates change, and how is that squared with "the submit policy untouched"?

- **U6** — RULE 0 against three headless or non-tab paths the draft keeps.
  - Draft location: line 162 ("crawled (headless ok...)"), line 170 ("browser-session for signed-in pages"), lines 185-186 (the PANT-2986 API lane "stays an optional registered lane")
  - Tension: RULE 0 says a headless result says nothing about a signed-in or gated site, in either direction. The draft handles a headless failure (amber) but takes a headless success as proof for green, adds signed-in sites through `browser-session`, and keeps a DealFrame path outside the T3 tab.
  - Question for planner: for a signed-in or gated board, can anything other than a T3 tab visit count toward green?

- **U7** — the draft is one epic folder, four slices, and `SCOPE_CLASS: multi-epic`.
  - Draft location: lines 101, 302-303, 320
  - Tension: the eight board-lane bug fixes and the separate T3 plugin epic both press on the same boundary, and the draft does not draw it.
  - Question for planner: which slices and which bug fixes are this epic, and which are named sibling epics?

## Convention violations

- **C1** — a new `/boards` route with charts contradicts the standing T3 decision.
  - Draft location: lines 165-167, 281
  - Convention: `docs/t3-integration.md` §"Decision in one paragraph" (the MCP server is the main surface; `/metrics` and the dashboard pages were dropped) and its `/metrics` row ("the agent draws them with T3's HTML renders when asked. No MCP App."); ARCHITECTURE.md §706-740, which the draft cites
  - Question for planner: explicit deviation with a reason, or align with the recorded decision?

- **C2** — the draft holds the owner's private floors and names, and `.pHive/` is tracked in this OSS repo.
  - Draft location: lines 15-17, 59, 111, 132-134, 147-149, 204, 235
  - Convention: the draft's own line 5-6 and 218-220; brief §4 "Private pay floors" and "Public tracking"; `git ls-files .pHive` returns 400 files and the draft is not ignored
  - Question for planner: do these documents get committed, and if so, what form do the numbers take?

- **C3** — user-layer work is planned as stories of a core epic.
  - Draft location: lines 113-114, 143-146, 194-197 (slot prompts, watchdogs, `sync-applications.mts`, the TSV)
  - Convention: CLAUDE.md "core/user-layer boundary"; owner rule "scripts go to internal tools first"; brief §4 "Public tracking"
  - Question for planner: where do the user-layer stories live and get tracked, given that the public tracker carries no personal data?

- **C4** — core is given content that reads like one owner's criteria.
  - Draft location: lines 152-153 (public board ids in `board-registry.ts`), line 175 ("Hard-excluded domains (finance, HR, legal, quota sales)")
  - Convention: CLAUDE.md boundary test ("if adding a site... requires editing core code, the boundary is wrong")
  - Question for planner: are the hard-red domains config values or core defaults, and does adding a board to the registry need a core edit?

## Posture mismatches

- **P1** — the UI is built as a Next route, which a real T3 plugin could not render.
  - Draft location: lines 165-167, 269, 281
  - Posture reference: `/pantheon/code/t3code/apps/web/src/components/chat/McpAppFrame.tsx:477-480` (an iframe with `sandbox="allow-scripts allow-forms"` over a `ui://` resource, data through tool calls); `src/mcp/apps/register.ts` (the six existing apps); GH #471 ("reusing/extending the `?embed=janus` / T3 plugin surface")
  - Question for planner: which parts are surface-neutral (`getBoardHealth`, `get_board_health`) and which (route, React SVG charts, server actions, the Playwright spec) would be rebuilt for the plugin epic?

- **P2** — the draft's change list omits the files that define the embed and plugin surfaces.
  - Draft location: lines 242-243
  - Posture reference: `public/pantheon-web-plugin.json` (`surfaces`), `t3/gigradar-plugin.json` (tool manifest, checked by a test), `next.config.js:37`, `docs/t3-integration.md`
  - Question for planner: which manifests and docs change when a tool or a route is added?

- **P3** — the slot runs keep applying by a user-layer script after the cutover.
  - Draft location: lines 36-42, 142-146
  - Posture reference: owner rule that lane findings land as fixes inside gigradar; `src/lib/apply/engine/drivers/linkedin.ts` and `t3_apply_start` exist in core
  - Question for planner: after slice B, does the LinkedIn apply itself run through core's apply engine, or only the ordering?

- **P4** — several new mechanisms sit beside existing ones without a stated relation.
  - Draft location: lines 128-130 (`priority_level` beside tier, match band, rank bucket and score; rank buckets have 0 live use), 156-158 (`source_runs` beside `scan_cycles`, `adapter_runs`, `tracker_runs`), 177-185 (`outreach_candidates` and four tools beside the warm-outreach tools, the funnel tables and `src/lib/store/avenues.ts`, merged in PR #484 and absent from the draft), 262-264 (`reverseOfferPolicy` beside `submitPolicy`)
  - Posture reference: CONTEXT.md (one explainable gate/rank pipeline); CLAUDE.md "Submit policy" (one engine, one kill switch, one audit log)
  - Question for planner: for each pair, extend, replace or coexist, and does the kill switch stop a reverse-offer send?

- **P5** — the level schema's engagement enum is narrower than core's type.
  - Draft location: lines 120-121 (`fractional-or-contract | full-time | any`), lines 125-126
  - Posture reference: `src/lib/types.ts:29` (`contract | fractional | contract-to-hire | full-time`)
  - Question for planner: where does `contract-to-hire` land, and why a new enum over a list of `EngagementType`?

## Notes

Coverage of the eight board-lane bugs:

| Bug | In the draft? |
|---|---|
| `update_gig_status` / bulk with no reason on some surfaces | Partly. Slice A covers it but names the wrong surface (H10) |
| `record_application` dropping confirmation and time | Yes, with an unproven mechanism (H11, H12) |
| `check_submit` blocking non-green gigs and creating `import:` gigs | No (H1) |
| fractionalfinders reading page 1 of 7 | No (H2) |
| placeholder Fractionus rates failing the floor | No (H3) |
| non-tech imports scoring yellow at 0 | No (H4) |
| BambooHR single-select "select all" | No (H5) |
| `sources:import` needing XDG env | No (H6) |

Checked and found consistent with the code: the tiering red-title return (`tiering.ts:54-59`), the green-to-yellow-only AI downgrade (`runner.ts:405`), the red draft guards (`runner.ts:603,686`), the retry branch (`applications.ts:216-231`), the optional MCP reason (`gigs.ts:512-538`), the four `report_browser_apply` statuses, and the unset `dailyDrainTime` wiring (`scheduler/index.ts:817`).

The owner questions (lines 259-264) do not ask anything his stored answers already cover. The opposite case is U1: a floor change taken as settled.

GH #471 itself says the T3 tab reuses `?embed=janus`, so the plugin epic and #471 disagree about the surface before this draft picks one (V1, P1).

## Out of scope (this pass)

Grill does not propose solutions, score quality, gate work, or prioritize findings. Each finding ends with a question for the planner; the planner revises the draft or documents accepted deviations before stories are written.

---

# Round 2 — section 9 addendum and its slice A, D and F stories

**Scope:** `design-discussion.md` §9 (lines 488-679) and the stories that implement it in `vertical-plan.md` (slice A lines 111-180, slice D lines 184-237, slice F lines 342-397, §7 lines 676-741).
**Round-1 status:** all 40 rows carry R, A or S in the draft's "Grill resolution" table (lines 691-737) and stay closed. They were not re-grilled.
**Round-2 open findings:** 34

Line numbers below are in `design-discussion.md` unless marked VP (`vertical-plan.md`).

## Summary (round 2)

- Vocabulary mismatches: 4 findings
- Hidden assumptions: 19 findings
- Unresolved tensions: 7 findings
- Convention violations: 2 findings
- Posture mismatches: 2 findings

## Vocabulary mismatches

- **R2-V1** — the stuck states are listed three ways.
  - Draft location: line 505 (`stuck → reopened → owner-cleared → submitted | abandoned`), line 527 (stored states omit `stuck`; "plain 'stuck' means no row"), `horizontal-plan.md` line 307 (state includes `stuck`)
  - Reference: round-1 V5 resolution ("stuck is a derived view")
  - Question for planner: is `stuck` a stored value or the absence of a row, and which list is the contract?

- **R2-V2** — "daily report" lands beside an existing "daily brief".
  - Draft location: lines 618-637 (`get_daily_report`, `open_daily_report`)
  - Reference: `get_daily_brief` (`src/mcp/tools/applications.ts:34`), whose description already covers "the actions due from the owner (questions, captchas, unsent forms, interviews, deadlines, replies, follow-ups)"; `open_today` (`src/mcp/apps/register.ts:182`)
  - Question for planner: what does an agent call for "how did today go", and how do the brief and the report differ in one sentence?

- **R2-V3** — "a cap per employer by level" reads two ways, and "open at once" is undefined.
  - Draft location: line 561 ("a cap per employer by level (open at once and in a rolling window)"), lines 574-577
  - Reference: `company-caps.ts` (a cap is `maxApplications` per `windowDays`, nothing else)
  - Question for planner: is the cap value set per level, or is one cap shared and only the ranking uses levels? Which application states count as "open"?

- **R2-V4** — the target counts "attempts" in one sentence and "sends" in the next.
  - Draft location: line 583 ("how many applications to attempt today"), line 586 ("The sends that happen are the smallest of four")
  - Reference: `countRecentApplications` counts recorded applications only (`applications.ts:714`)
  - Question for planner: does a blocked, needs-answer or abandoned attempt use up the target?

## Hidden assumptions

- **R2-H1** — "illegal transitions are refused" with no transition table.
  - Draft location: line 532; VP line 173 ("every lifecycle transition; an illegal one is refused")
  - Why this matters: the test cannot be written from the draft. Open cases: stuck to abandoned with no reopen, abandoned back to reopened, owner-cleared to abandoned, and anything after submitted.
  - Question for planner: what is the full from/to table, and who may make each move?

- **R2-H2** — "owner-cleared" is called a human event, but an agent records it.
  - Draft location: lines 514, 538-539; VP line 146
  - Why this matters: `set_stuck_application_state` is a tool call. The card has a button to start and a chip to show state, and no owner control for "cleared". The stored fact is the agent's belief.
  - Question for planner: what evidence does owner-cleared carry, and can the owner set it himself?

- **R2-H3** — nothing claims a reopened item for one lane.
  - Draft location: lines 508, 525-531
  - Why this matters: the row holds state, blocker, URL and times, with no holder. The four daily slot runs, the watchdogs and a work-together thread can each act on the same gig. Two agents can reopen it, or a slot run can re-attempt it from the queue while the owner is in the tab, and both can submit.
  - Question for planner: what stops a second lane from touching a gig that is reopened or owner-cleared?

- **R2-H4** — there is no rule for a reopened item that nobody finishes.
  - Draft location: lines 505, 514, 527-531
  - Why this matters: a closed tab, an ended thread, a T3 restart or a pulled posting leaves the row at reopened or owner-cleared forever. `tab_url` is stored as "that exact page", but form pages often carry session tokens that expire. Abandonment needs a caller, and none is named for these cases.
  - Question for planner: when does a stale work row time out, who abandons it, and what replaces a dead `tab_url`?

- **R2-H5** — abandoning does not change the evidence that made the item stuck.
  - Draft location: lines 524, 537; line 177 (auto-resolve "on a terminal report, a recorded application or a reasoned ignore")
  - Why this matters: detection is derived from reports. After an abandon, the same `blocked` report still exists, so the derived view still says stuck. Abandon is not in the auto-resolve list.
  - Question for planner: what does abandoned do to the issue, the queue item and the gig status, and can the item be picked up again later?

- **R2-H6** — "the existing auto-resolve" is a slice A story, and it fires on any `record_application`.
  - Draft location: line 515; VP line 174
  - Why this matters: a sync import or another lane recording the gig marks this episode submitted, whether or not this flow sent it. The case with no work row (never reopened) is unstated. A key of `stuck:<gigKey>` cannot also hold "a fresh row generation" (lines 525, 533).
  - Question for planner: what ties a recorded application to one stuck episode, and what is the row's real key?

- **R2-H7** — the time-based sweep can fire while the owner is clearing the page.
  - Draft location: lines 544-546 ("a newer derived event wins, and the work row goes back to reopened"); line 172 (5-minute cron)
  - Why this matters: a `started` report with no terminal report past `apply.stuckAfterMinutes` is a derived stuck event. A slow CAPTCHA or a test produces one mid-flow, which resets owner-cleared to reopened and may notify again.
  - Question for planner: does a time-window event count as "newer", and is the window paused while a row is reopened?

- **R2-H8** — the reopen flow assumes a new tab is right and an agent session is running.
  - Draft location: lines 500-503, 517-518; VP lines 144, 147, 155-157
  - Why this matters: RULE 0 says reuse the existing tab for the site and leave a verification page open. Slice A's own report story leaves the tab open. Reopening or reloading it can discard the half-filled form and the challenge. The button goes through `sendMessage`, which in T3 asks "Send this message from …?" on every click (`McpAppFrame.tsx:312-318`) and needs a live thread session. "Copy link" lets the URL reach a browser that is not the signed-in T3 tab. On `/`, stuck issues join "Needs you", where "Open browser to help clear it" opens a browser on the host (`src/app/issues/issues-client.tsx:379`).
  - Question for planner: reuse or reopen when the tab is still there, what happens with no running session or on the phone, and which buttons can a stuck issue show on `/`?

- **R2-H9** — third-party text reaches the model through two paths the `textContent` rule does not cover.
  - Draft location: lines 547-548, 608-609; VP line 367 ("readable by agents")
  - Why this matters: `textContent` protects the app's DOM. The resume bundle returns page text and the blocker detail as a tool result, and notice text is returned by `get_daily_report`, `list_apply_batch` and `get_apply_overview`. The button's chat message is sent as the owner's own message; if it includes the blocker detail or URL, page-authored text arrives with the owner's authority.
  - Question for planner: what exactly is in the `sendMessage` text, and how is page text marked as data in tool results?

- **R2-H10** — a learned limit is an agent's reading of a page, and one reading can close a platform.
  - Draft location: lines 565-571, 592-595, 612-613
  - Why this matters: `value` and `resetAt` are parsed by the reporting agent from the notice. Nothing checks them against the evidence, and no bounds are stated (a value of 0, a reset weeks out). Only the latest observation is used, a learned value can only lower, and a hit closes the platform "whatever either number says". A misread upsell banner or a weekly notice can stop a platform until the owner notices and clears it.
  - Question for planner: what bounds and cross-checks apply to `value` and `resetAt`, and how does the owner learn that a platform was closed by an observation?

- **R2-H11** — the draft does not say which lanes feed the ledger.
  - Draft location: lines 567-570; VP lines 362, 367
  - Why this matters: both feeds are tools an agent calls. The core drivers behind `attemptSubmit()` and the slot-run script are not named. A headless 429 from a source fetch is not evidence of an apply limit under RULE 0, and nothing excludes it.
  - Question for planner: which lanes write observations, and which signals are refused as evidence?

- **R2-H12** — an observation has a value and no window, and the built-in default is missing from the minimum.
  - Draft location: lines 565-566, 593-594
  - Why this matters: the existing cap is per rolling 24 hours (`queue.ts:75`), and core ships a default of 40 for `linkedin-easy-apply` (`queue.ts:62`). Platforms state daily, weekly and monthly limits, with resets in their own timezone. Line 593 takes the minimum of config and learned and does not place the default. No observation ever expires, so a platform that raises its limit stays lowered.
  - Question for planner: what window does `value` carry, where does the built-in default sit, and when is an observation too old to use?

- **R2-H13** — "the smallest of four" leaves out limits that already exist.
  - Draft location: lines 581-590
  - Why this matters: graduated mode uses the per-rule `AutoFireRule.dailyCap` (`schema.ts:275`, `autofire.ts:456`), other modes use `resolveSubmitDailyCap` with overrides, and `checkDailyCapNotExceeded` counts "submissions from all sources and channels" (`autofire.ts:172`). "The policy cap where it applies" does not say where it does not. The save warning covers only "an automatic mode" and only `save_config_section`.
  - Question for planner: which caps are in the minimum for each mode and lane, and does the policy cap bind a browser lane or only advise it?

- **R2-H14** — the target is enforced by a read-only tool that reserves nothing.
  - Draft location: lines 572-573; VP line 369
  - Why this matters: `list_apply_batch` "fills the target and stops", but two slot threads or a watchdog reading it at once each see the same remaining count. `check_submit` has the same property by design. The target can be overshot by parallel lanes.
  - Question for planner: where is the target actually held, and what is the overshoot bound with N lanes?

- **R2-H15** — "level, then fit" is laid over slot logic that is keyed on a single fit score.
  - Draft location: lines 574-577, 606-607; VP line 370
  - Why this matters: `company-slots.ts` ranks by `fitScore` (60% match, 20% tier, 20% pay, line 108) and uses that score for holdback, reserved slots and `immediateReleaseFitScore` (lines 158-180). The draft does not say how those thresholds behave under a level-first order, what ranks siblings when no levels are configured (the default for any other install), or where an unleveled sibling sits (61% unleveled was measured under the draft rules).
  - Question for planner: what is "most valuable" with no levels, with one unleveled sibling, and for the holdback rules?

- **R2-H16** — employer identity and arrival order can make the held reason false.
  - Draft location: line 577 ("held: a higher-level role at this employer is open"); line 562
  - Why this matters: a staffing firm posting for many clients is one company key, so a default cap holds unrelated roles. A gig with no company has no key. A higher-level role that arrives after a lower one was sent is held by a spent cap, and the fixed reason text says the opposite.
  - Question for planner: how are agencies and missing companies treated, and what reason does a late higher-level role get?

- **R2-H17** — "pure composition, no new aggregation" assumes the source models can answer for a past day.
  - Draft location: lines 629-636, 643-644, 652; VP lines 210, 224-225
  - Why this matters: `listStuckApplications` is a view of now. Employer slot state is current, and no per-day record of cap decisions is named. Remaining platform budget is a rolling 24-hour figure. The test "numbers equal the source models" passes trivially if both read the same present state. The "day" boundary (profile timezone against UTC stores) is not stated.
  - Question for planner: for each report section, what stored record makes yesterday reproducible?

- **R2-H18** — "replies, interviews and rejections" has no named source.
  - Draft location: lines 626, 636 ("application stages and mail outcomes")
  - Why this matters: mail outcomes come from a mailbox. The owner's rule puts Gmail under RULE 0, and round-1 H19 mentioned a "Gmail OAuth classifier" for a different lane. The report's reply counts depend on which read path is allowed and whether it ran that day.
  - Question for planner: which mailbox read feeds the report, and what does the report show on a day it did not run?

- **R2-H19** — several "verify: yes" rows need the owner and a live site.
  - Draft location: lines 663-664; VP lines 176-177, 388, 695-698
  - Why this matters: "one stuck CAPTCHA flow end to end", "the tab stays open; the turn ends with a question", T3 screenshots in two themes, and "one day of the core drain read by the owner" cannot be produced by a verify agent alone. A CAPTCHA cannot be summoned on demand, and an MCP App renders in a thread, not in a preview tab.
  - Question for planner: what counts as evidence for each of these rows, who produces it, and does the slice's ship wait for it?

## Unresolved tensions

- **R2-U1** — the owner clears the page, then `check_submit` can still say no.
  - Draft location: lines 503, 549-550; VP line 175
  - Tension: `check_submit` returns `allowed: false` in manual mode, for a non-green gig (kept as owner policy in H1), at a reached cap, and under slice F for a closed platform, a met target or an employer hold. The state machine has no state for "cleared but refused", and step 4 ("the agent submits") is unreachable in those cases after the owner has done his part.
  - Question for planner: what happens to the item, the tab and the owner's effort when the check refuses after owner-cleared?

- **R2-U2** — the limits in the minimum run on different clocks.
  - Draft location: lines 586-587, 571
  - Tension: the policy cap is a trailing 24 hours moving to local-day overlap (H12), the platform budget is a rolling 24 hours, a hit ends at `reset_at`, the target is "today", and an employer cap is a window of days. "Which limit stopped the day" (line 611) needs one clock.
  - Question for planner: what is the day for the target, and how is each limit read against it?

- **R2-U3** — a per-level target against "highest level first" and against daily volume.
  - Draft location: lines 558, 572-573, 610-611
  - Tension: with a target per level, a short P1 day either spills into P2 or leaves the day under target. The owner wants real applications going out daily. A work-together submit late in the day may also meet a target that is already full.
  - Question for planner: does unused per-level target spill down, and is a work-together submit exempt from the target?

- **R2-U4** — a default cap for every employer against "nothing is guessed".
  - Draft location: line 575 against line 578
  - Tension: preset employer caps carry a `sourceUrl` as evidence (`company-caps.ts:11-15`), and platform limits must come from a notice. A default employer cap is a number with no evidence. Today an employer without a cap has "no budget: every role may go" (`company-slots.ts:137`).
  - Question for planner: is the default cap absent unless the owner sets it, and how is it labelled beside evidenced caps?

- **R2-U5** — a stuck top role holds its employer's slot while it waits.
  - Draft location: lines 561-562, 527-531
  - Tension: with an "open at once" cap and level-first ranking, a P1 role that is reopened or stale keeps its siblings held. Combined with R2-H4, one unattended CAPTCHA blocks an employer with no end date.
  - Question for planner: does a stuck or abandoned role release its slot, and when?

- **R2-U6** — slice A was "soonest", and it now carries nine stories and a manual gate.
  - Draft location: lines 670, 673-674; VP lines 146-147, 655, 740
  - Tension: stuck flags must surface at once. `a-stuck-today-block` now depends on `a-stuck-work-together`, which depends on slice 0 and a live CAPTCHA check. VP line 655 suggests shipping "A-stuck" and "A-ledger" apart, while §9.4 says one ship per slice. The ledger story is also said to run "beside slice D" while slice F ships after B.
  - Question for planner: can the plain stuck flag ship before work-together, and which ship carries the ledger story?

- **R2-U7** — the report is "a closed day", and the owner's question is usually about today.
  - Draft location: lines 641-648, 651-652
  - Tension: Boards is "right now" and the report is "a day", yet the report lists limits remaining and current stuck states. With Today, Boards, the daily brief, `get_apply_overview` and `get_apply_tally`, the draft counts three overlapping views where at least five exist.
  - Question for planner: does the report show an open day, and which view is the one the owner is told to read?

## Convention violations

- **R2-C1** — slice F sits outside the boundary the draft itself drew.
  - Draft location: line 728 (U7: "this epic is slices 0, A-E"), line 477 (unknowns), against lines 564 and 670
  - Convention: the round-1 U7 resolution and the `SCOPE_CLASS` line
  - Question for planner: is slice F in this epic, and do the scale and scope lines change?

- **R2-C2** — the security rows for the addendum are proposals, and the enforcement stories have none.
  - Draft location: line 665; VP lines 687-688 ("Rows for the owner additions are this plan's proposal; the recorded escalations predate them"), VP lines 718-722
  - Convention: `hive/agents/tpm.md` (flags are recorded through `ESCALATION_FLAGS` into cycle state); the plan's own rule that plan-audit runs before execution
  - Question for planner: are the addendum rows recorded in `.pHive/cycle-state/priority-ladder-and-platform-health.yaml`, and why do `f-platform-limits-enforced`, `f-daily-target` and `f-employer-caps-by-level` (which decide what is sent or held) and the ledger's write tool carry no plan-audit?

## Posture mismatches

- **R2-P1** — "one ship per slice" includes slices that this repo cannot ship alone.
  - Draft location: line 670; VP lines 415-416, 740-741
  - Posture reference: `hive/agents/tpm.md` working-state invariant; round-1 C3 (user-layer stories live in the owner's internal tools repo)
  - Question for planner: what does "ship" mean for slice E, whose stories are user layer, and for B and F while the pacing PR has no named owner?

- **R2-P2** — `stuck_work` is a fourth place that holds the state of one application.
  - Draft location: lines 525-541
  - Posture reference: round-1 P4 resolution ("relations stated"); existing `apply_queue` states (`parked`, `deferred`), `needs_answer`, `issues`
  - Question for planner: for a parked or needs-answer item, which store is read first, and which one wins when they differ?

## Notes (round 2)

- `AssessmentPolicy` exists in config (`schema.ts:418`, `543`), so the "assessment-policy verdict" in the resume bundle has a core source. No finding.
- The `sendMessage`-not-`openLink` choice matches T3's host: `openLink` calls `window.open` (`McpAppFrame.tsx:306-311`). No finding on that choice itself.
- The target-against-cap ordering ("the target can never raise the cap") is consistent with CLAUDE.md's submit-policy rule. The open part is which caps are in the minimum (R2-H13).
- Owner values are git-ignored at `docs/private/` (`.gitignore:68`), and §9 carries no owner numbers.

## Out of scope (this pass)

Grill does not propose solutions, score quality, gate work, or prioritize findings. Each finding ends with a question for the planner.
