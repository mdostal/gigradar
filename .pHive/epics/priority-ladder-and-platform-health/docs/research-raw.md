# Research (raw) — priority-ladder-and-platform-health

Researcher persona, 2026-12-19. Worktree = origin/dev @ 63732d95 (clean). Live data read-only, aggregates only.

## !! TOP-LINE SURPRISES (read first)

1. **The 4x/day "slot runs" do not touch core's apply_queue.** They are T3 scheduled tasks
   ("gigradar paced run — slot N/4", four fixed owner-local times, + 4 "slot watchdog" tasks at :10) whose prompts
   re-rank and apply from a USER-LAYER file `<state-dir>/apply/linkedin-queue.tsv`
   (897 rows; `priority` column is "-" on every row) via `linkedin-easy-apply-v3.js`, then sync with
   `<state-dir>/import/sync-applications.mts`. Prompt hardcodes its own ordering:
   "draft rows first, then composite priority favoring fresh (<12h boost, >3d decay) + strong role fit +
   highest top-of-range pay (two owner pay tiers, then rest)" and floors at the owner's hourly and annual floors.
   LinkedIn Easy Apply only. → A core ladder changes nothing in the slot runs unless the prompts
   (user layer, T3 scheduled tasks) are rewritten to read ladder order from gigradar (e.g. list_apply_queue
   or a new tool). Owner live config has NO `apply.dailyDrainTime`, so core `runDailyApply` never runs on the owner's host.
2. **Pacing/ApplyRankingConfig is uncommitted WIP in the MAIN checkout** `/pantheon/code/gigradar`
   (dirty tree: `src/lib/apply/pacing.ts` (534 lines, untracked), `ApplyRankingConfig`/`ApplyPacingConfig`
   in `src/lib/types.ts:~820-885`, `ApplyRankingConfigSchema` in `src/lib/config/schema.ts:330`, edits to
   `queue.ts`, `daily-apply.ts`, `scheduler/index.ts`, funding store/tools). NOT on origin/dev and NOT in
   this worktree. The ladder's natural plug point (`scoreQueueCandidate`) only exists there. Must sequence
   after that lands (or rebase on it); otherwise two competing priority mechanisms + merge conflict.
3. **DealFrame integration already exists** (PANT-2986, merged): `src/lib/funnel/{adapter,dealframe,workflow,cardea}.ts`,
   `src/lib/store/funnel.ts`, tables `funnel_batches/funnel_outcomes/funnel_cursors` (schema.ts:1121-1151),
   CLI `scripts/funnel.ts`, doc `docs/PANT-2986.md`. It talks to DealFrame's **MCP API**
   (`https://api.dealframe.ai/functions/v1/mcp-server`, env `DEALFRAME_API_KEY`, `DEALFRAME_TOOLS`) with
   two-step operator approval and Cardea dispatch. Requirement says "DealFrame web app driven in the owner's
   browser (app.dealframe.ai)". Tension: API adapter vs RULE-0 browser lane. Funnel tables are absent in the
   live DB (never run / live DB on older schema).
4. **/config/rank-buckets UI and /metrics page no longer exist** — removed in PANT-1559 (commits f8a8cfdb,
   8042c7dd). ARCHITECTURE.md:706-760 says UI is T3 threads + MCP; dashboard `/` is the "local fallback page".
   Rank buckets are only editable through MCP `save_config_section`/`propose_config_edit` (groups section).
5. **Rank buckets are unused live**: 0 gigs with a non-null rank_bucket; owner config has one group (the primary group)
   with no `rankBuckets`.
6. **P4 is below the live gate floor**: the owner's FT profile minRate is the live full-time gate floor; the P4 floor
   (the owner's full-time floor) is lower. P4 gigs fail the gate (out-of-band) → never auto-drafted/queued (auto-draft/auto-fire require in-band).
   Ladder must evaluate gigs the gate rejects, or the owner must lower floor / add a group.
7. **"fractional.io" unverified** — web search found no such board; nearest are fractionaljobs.io (already
   source `fractionaljobs`, `src/lib/sources/fractionaljobs.ts`), gofractional, fractionus, fractionalfinders.

## A. Rank buckets

FILES
- `src/lib/matching/rank-bucket.ts:30-36` extractRate(): `r.min ?? r.max`, **no unit conversion**, ignores `rate.unit`; null if compAnomaly flagged-unverified.
- `rank-bucket.ts:38-40` rule needs ≥1 of minRate/maxRate/keywords; `:43-78` AND within rule; rate criterion + no rate → rule fails ("gig has no published rate"); keywords = `firstWholeWordMatch(title+description)` from tiering.ts.
- `rank-bucket.ts:86-102` assignRankBucket(gig, rules): first match wins, `bucket:null` if none.
- `src/lib/types.ts:442` GroupConfig.rankBuckets?: RankBucketRule[]; `:449` rankBucketAiOverlay; `:469-476` RankBucketRule {label, description?, minRate?, maxRate?, keywords?}; `:489-494` RankBucketAssignment {bucket, source:"rule"|"ai"|"manual", confirmed, reason?}; Gig.rankBucket / matchedRankBuckets (types.ts ~1271-1279).
- `src/lib/config/schema.ts:118-130` RankBucketRuleSchema (label "all" reserved); `:150-155` unique labels per group.
- Computed: `src/lib/apply/runner.ts:417-450` per scoped group, rule → optional AI overlay (`rank-bucket-ai-overlay.ts`, capped RANK_BUCKET_AI_OVERLAY_CAP per cycle). Primary group's assignment flattened to `rankBucket`.
- Stored: `src/lib/store/db.ts:139-140` ensureColumn gigs.matched_rank_buckets / rank_bucket (TEXT JSON); `src/lib/store/gigs.ts:52-53,104-105,236-277` (UPSERT preserves `source:"manual"` entries), `:813-841` setRankBucket, `:854-889` setCompAnomaly re-assigns buckets.
- Read: `src/lib/store/company-slots.ts:71,88` uses rank_bucket.
- MCP: `src/mcp/tools/gigs.ts:334-355` confirmRankBucket(key, bucket|null, groupId?) validates label against group; tool registered `gigs.ts:561`; MCP App `src/mcp/apps/ui/app.js:294`.
- Epics `rank-buckets` (4 stories) and `rate-band-match-quality` (6 stories): all `status: complete`.

BLOCKERS TO EXPRESSING THE LADDER AS RANK BUCKETS
- No engagement-type criterion (P1/P3 fractional vs P2/P4 full-time cannot be told apart by rule).
- No rate unit: an hourly-sized `minRate` would match a tiny annual figure and an annual-sized `minRate` would never match an hourly gig; mixing units in one ordered list is unsafe.
- No "unbanded passes" option: rate criterion + no rate = fail. P1 needs "at or above the owner's P1 hourly threshold OR unbanded".
- No OR within a rule (P1 = rate≥150 OR no rate); only first-match ordering.
- Per GROUP, not global: owner-named labels per group, "two groups' bucket lists never need to match"; ladder is cross-group/global and a priority ORDER, buckets are labels (order = evaluation order only, not stored as rank).
- Only evaluated for gigs whose source is in group scope; not for gate-failed gigs? (it runs for every scoped group regardless of pass — runner loop over scopedGroups, ok) but P4 gigs are out-of-band.
- extractRate uses min; P2 (the owner's P2 annual threshold) on a band that straddles it: min fails, max passes (live: rate_unit=year, min clears P2 = 26 gigs, max clears P2 = 222).
- Keywords only (no title-vs-description scope); P1 "CTO & tech leadership" keyword must hit title — description hits produce false P1s.

## B. Engagement type and rate normalization

- `src/lib/types.ts:29` EngagementType = contract|fractional|contract-to-hire|full-time. `:44-68` EngagementProfile {id,label,types[],minRate,privateFloor?,askRate?,highRate,maxHours?,maxHoursAtHighRate?,rateUnit:"hour"|"year"}. `:1095` Rate = {min?,max?,unit:"hour"|"month"|"year"}. Gig.employmentType = "contract"|"fractional"|"full-time" (no CTH; CTH via contractToHire bool).
- `src/lib/matching/gate.ts:284-289` effectiveEngagementType(): contractToHire → CTH; employmentType; rate.unit year → full-time (unless flagged); else undefined (treated permissively as hourly).
- `gate.ts:424-438` normalizeRate(gig, "hour"|"year"): uses `min ?? max`; month→hour only with weeklyHours (÷ weeklyHours*4.33); never hour↔year.
- `gate.ts:416-420` postedPayCeiling() uses max. `src/lib/apply/pay.ts:36` privatePayPriority(); `effectiveAnnualPostedPay` feeds queue `pay_top` (annual).
- `src/lib/metrics/application-dimensions.ts:58-64` payBand() uses `max ?? min` (opposite of normalizeRate).
- match band: `src/lib/matching/match-band.ts` computeMatchBand(); in-band/near-band/out-of-band, uses matchProfiles(); no-rate gigs fail open (resolveDisplayBand).

LIVE DB (gigs = 3104)
- rate_unit: NULL 2011 (65% no rate), year 744, hour 336, month 13.
- employment_type: NULL 2604, full-time 446, fractional 46, contract 8. contract_to_hire: NULL for all 3104.
- match_band: NULL 1549, in-band 974, out-of-band 524, near-band 57.
- tier: green 1644, yellow 1182, red 194, NULL 84. status: new 933, applied 653, archived 1151, ignored 355, interview 12.
- year by coalesce(max,min): at or above P2 223, between the full-time floor and P2 416, below the full-time floor 105. hour: at or above P1 165, between P3 and P1 91, below P3 80.
- Live primary group: an hourly profile (contract+fractional, hour, the owner's hourly minRate and highRate) and a full-time profile (full-time+CTH, year, the live full-time gate floor). The level thresholds (P1-P4) map to neither directly.
- Implication: "unbanded" is the majority case; engagement type is unknown for ~84% unless inferred from rate unit or title ("fractional", "interim", "part-time").

## C. Apply queue ordering

BASE (worktree/origin/dev)
- `src/lib/store/apply-queue.ts:42` `DRAIN_ORDER = "has_draft DESC, pay_top DESC NULLS LAST, created_at ASC, id ASC"`; index `idx_apply_queue_drain(platform,state,has_draft,pay_top,created_at)`.
- `apply-queue.ts:235-236` ClaimApplyItemInput.priority?: (gigKey, needsCheck) => number — **the existing hook**; `:254-301` claimNextApplyItem: SQL candidates in DRAIN_ORDER, then if priority given JS-sort desc by rank (stable → DRAIN_ORDER is tiebreak), then company cap/slot checks (`evaluateCompanyCap`, `checkCompanySlot`).
- `src/lib/apply/queue.ts:~215-220` nextApplyItem builds priority only when some engagement profile has privateFloor: `privatePayPriority(gig, config)`.
- `listApplyQueue` (`apply-queue.ts:194-212`) also ORDER BY DRAIN_ORDER; MCP `list_apply_queue` description hardcodes "(a gig with a draft first, then highest pay, then oldest)" (`src/mcp/tools/apply.ts:~78`) — must change with ladder.
- `src/scheduler/daily-apply.ts:15-79` runDailyApply: one claim per local day (`scheduled_apply_runs.local_day`); groups waiting items by platform into Map (insertion order = DRAIN_ORDER of first row) and drains **platform by platform** via `drainApplyQueue({platform,max})` (`apply-loop.ts:617-632`). → a global ladder across platforms is NOT honored: all of platform A drains before platform B. Ladder needs cross-platform interleave (claim without platform, or order platforms by best ladder rank).
- Scheduler wiring `src/scheduler/index.ts:817-834` dailyApplyJob only if `config.apply.dailyDrainTime`.
- apply_queue.platform values are host-ish ids from `platformForUrl()` (`src/lib/apply/queue.ts:455-471`): known hosts→id, linkedin /jobs→linkedin-easy-apply, else raw hostname (live: "gofractional.com", "<an employer careers host>", "fractionaljobs.io").
- Live queue: queued linkedin-easy-apply 138, <an employer careers host> 6, gofractional.com 4, fractionaljobs.io 2; parked bamboohr 1. apply_attempts: 1 row total (bamboohr filled). scheduled_apply_runs: 0 rows. → core queue is essentially not being drained on the owner's host.

WIP (main checkout, uncommitted)
- `pacing.ts:358-426` scoreQueueCandidate(item, gig, config, nowMs): needsCheck→1000; below private floor→-1000; else `floorPriority*100 + draftBonus(10) + weighted(fit .45, pay .30 anchored at a fixed annual pay anchor, freshness .25) - stalePenalty`. Ladder rank would slot as the highest-order term (e.g. `(L - ladderIndex)*1000 + ...`) or as a pre-filter before this.
- `pacing.ts:428+` rescoreAndPruneApplyQueue (evicts red/out-of-band/stale/low-fit — would evict P4 out-of-band items!). DEFAULT_APPLY_RANKING.evictRedAndOutOfBand = true.
- `pacing.ts:59-66` DEFAULT_APPLY_PACING {runsPerDay 4, slotTimes (four fixed times), runAfterScan, carryoverUnused}; `computeSlotBudget`, `resolveSlotIndex`; daily-apply WIP claims `${day}#slot-N`.
- WIP queue.ts priority closure gets `meta {payTop, hasDraft, createdAt}` (third arg) — signature change to ClaimApplyItemInput.priority.

## D. Applications tagging

- Table `applications` (schema.ts:285; live): gig_key PK→gigs, channel NOT NULL, resume_used, answers_used, confirmation, submitted_at, stage, stage_updated_at, date_known, last_inbound_message_at, replied_since_inbound, cover_letter_used, answer_set_used, sent_from, ats_url, board_url, tailored_resume_id. One row per gig (PK) → one channel string per application; no multi-tag column.
- `src/lib/store/applications.ts:25-54` ApplicationDetails; `:63-74` applicationUrls() (board URL wrapping ATS yields atsUrl); `:188-270` recordApplication (existing non-"unknown" channel is kept; urls fill-if-empty); `:396-417` listApplicationLedger joins g.source_id; `:507-550` importApplications; `:573+` enrichApplication.
- MCP `record_application` (`src/mcp/tools/applications.ts:58-86`): channel free string 1..100, atsUrl, boardUrl, sentFrom, aliasUrls... `import_applications` channel "a platform id such as linkedin-easy-apply, or manual". `report_browser_apply` (`src/mcp/tools/apply.ts:~110-140`): platform regex `^[a-z0-9][a-z0-9.-]{0,199}$`, statuses filled|needs-answer|rate-limited|budget; table apply_browser_reports(platform, reserve_slots).
- `gigs.source_id` = discovery source; user-layer importers mint synthetic ids: `linkedin-feed` (sync-applications.mts:20,42 — every TSV LinkedIn row), `applied-direct` (:33), `applied-gofractional` (apply-tracker-rows.mts:27), applied-ashby/-greenhouse/-wellfound/-lever/-ateam/-other, `import` (core importApplications). So source_id ≠ true discovery board for imported rows.
- Analytics already exists: `src/lib/metrics/application-dimensions.ts` withApplicationDimensions(): dimensions platform (`applicationPlatform(channel, source, platformForUrl(gig.url))` → label), channel, source, ats, roleGroup (multi-valued string[]), payBand, engagement, seniority, roleFamily. `application-analytics.ts:4-17` DIMENSIONS; dimension values are already `string[]` → multi-tag fits. `src/lib/store/apply-attempts.ts:342-358` applyTally({byDay}) groups by apply_attempts.platform + submissions (MCP `get_apply_tally`, `/applied` page table "Platform"). `get_metrics` (`src/mcp/tools/gigs.ts:606-622`, loadMetricsView) — "numbers the /metrics page shows" (page deleted). `get_apply_overview` (`apply.ts:66`).
- LIVE applications = 919 (ledger TSV = 1114 rows: submitted 613, skipped 328, closed 67, needs-answer 59, ...).
  channel shapes: plain 622, `tracker:*` 206, `a>b` 81, `a/b` 10. Top: linkedin-easy-apply 373, tracker:linkedin 149, unknown 64, wellfound 56, ats 43, tracker:wellfound 30, TalentHop>Greenhouse 27, TalentHop>Ashby 24, greenhouse 22, gofractional 21, tracker:ateam 18, ashby 11, a.team 11, sweep>Ashby 9, tracker:gofractional 7, braintrust 6, email-lead>Greenhouse 3, web/lever 2, gofractional/jazzhr 1, fractionus/linkedin 1, fractionaljobs.io 2 vs fractionaljobs 1 ...
  Fill: board_url 22/919, ats_url 19/919, sent_from 16/919. stage: applied 636, expired 220, rejected 49, screen 10.
  applications by gig source_id: linkedin-feed 553, applied-wellfound 55, applied-ashby 54, applied-other 50, applied-greenhouse 47, wellfound 30, ateam 20, applied-direct 19, import 16, applied-gofractional 14, gofractional 13, linkedin 11, braintrust 8, fractionaljobs 7, ...
  Ledger TSV channel: linkedin-easy-apply 743, wellfound 80, ats 55, a.team 42, TalentHop>Ashby 32, ... `gofractional/wellfound`, `gofractional/ashby` use "/" while task text says `gofractional>bamboohr` uses ">" — both separators in use; also case (TalentHop vs talenthop), host-vs-id (fractionaljobs.io vs fractionaljobs), "a.team" vs "ateam".
- Missing: a parsed (discoveryBoard, applyPlatform[]) pair; a canonical board id registry mapping aliases; backfill from channel strings + board_url/ats_url + gig.url + source_id.

## E. Health surfaces

- `get_source_health` → `src/mcp/tools/ops.ts:221-240` sourceHealth(): per raw config source {id,label,enabled,session readiness (checkSessionReadiness), openIssues (issues.context.sourceId)} + getLastScanCycle + codeFreshness. No scan success/fail history, no counts, no apply side.
- `src/lib/status/dashboard-health.ts` is only probeDashboard() (port env GIGRADAR_DASHBOARD_PORT default 3000; live 3917 per docs/linux-supervision.md:22).
- `src/lib/status/status-strip.ts:185-228` computeCycleCompleteness / computeStatusStrip; `src/lib/status/watchdog.ts`; `src/app/now-strip.tsx`.
- `scan_cycles` (schema.ts:727): completed_at, sources_total, incomplete_source_ids JSON, trigger (NULL|t3-scheduled). Live: 92 cycles 2026-12-03..12-19 (9 t3-scheduled). Only *which* sources failed — no per-source fetched/new/passed counts or error text. `src/lib/store/scan-cycles.ts:46,67`.
- `adapter_runs` (+ `adapter_run_results`): errors JSON {sourceId,message,needsVerification?} per run — live 0 rows (dashboard-triggered runs only).
- `src/scheduler/backoff.ts`: per-source backoff in memory only (not persisted).
- `issues` table (schema.ts:649): source like "runRadar:<sourceId>", live 56 total / 6 open. `tracker_runs` per tracker outcome ok|partial|parse-failed|needs-sign-in|needs-human|failed (good model for a per-board run row).
- Proxy for last-success per source: max(gigs.last_seen) by source_id (scan stamps every returned gig; e.g. many sources share 2026-12-19T14:05:53.099Z) — but a source returning 0 results never bumps it.
- Apply side: apply_attempts by platform (1 row live), applications.submitted_at by channel, apply_platform_holds, apply_browser_reports. Slot-run outcomes live only in T3 thread messages + TSV.
- MISSING for a daily per-board light: (1) persisted per-source scan run row {sourceId, cycleId, startedAt, ok|partial|error|needs-sign-in|skipped-backoff, fetched, new, passed, error}; (2) per-board apply daily outcome (submitted/failed/blocked) keyed by canonical board id incl. browser applies recorded via record_application; (3) green/amber/red thresholds in config (stale hours, error streak); (4) a board identity joining scan source ids ↔ apply platform ids ↔ channel strings ↔ tracker ids ↔ accounts (`src/lib/accounts/platforms.ts`).

## F. Outreach / CRM pieces

- warm_leads (schema in `src/lib/store/warm-leads.ts:~85-100`): person_id NOT NULL → people, gig_key, status enum, approach enum (referral-ask, recruiter-ping, soft-reconnect, second-degree-connect), channel, approved_message, sent_at. Person-centric; a reverse-offer target is company-centric (no person yet) → does not fit without a person.
- MCP `src/mcp/tools/warm-leads.ts:105` suggest_warm_outreach, `:155` record_warm_outreach_sent (refused unless approved; approve_warm_outreach requires owner_approved literal true). NO_SEND posture.
- networking_opportunities: gig_key REFERENCES applications(gig_key) → only applied gigs. platform column = event platform.
- people/companies: `src/lib/store/people.ts:157-292` StoredCompany {key,name,kind company|agency,domain,first/last contact}; linkCompanyToApplication. Live: companies 44, people 116, warm_leads 0, networking_opportunities 9.
- public_research_dossiers (`src/lib/store/research.ts:59-72`) subject_kind company|gig|... extracted_facts_json — 35 live rows; a place company size could be captured.
- Funnel (PANT-2986) as above: company {opportunityId,name,domain,icp} → stakeholder map → call list/sequence → upsertProspect → Cardea dispatch; `funnelLedger` in store/funnel.ts. Retainer concepts exist only in engagements/contracts (`src/lib/store/engagements.ts`, MCP `check_retainer_burn` in `src/mcp/tools/engagements.ts:356`).
- Company size: **no field anywhere** in src (grep companySize/headcount/employeeCount = 0). Live gigs.raw mentions employees only in 4 fractionus + 1 gofractional. "small/mid company" needs a new signal (research dossier fact, board metadata, or owner/agent-entered).
- Owner notes (user layer): MASTER-STATE.md references DealFrame workspace at app.dealframe.ai and #459/#460 funnel adapter; a prior manual reverse pitch to a recruiter contact sits in `<state-dir>/today/`.

## G. Dashboard charting

- No chart library in package.json deps (next 15, react 19, tailwind 4, @tanstack/react-table only). No recharts/d3/svg charts in src/app (only chevron svgs). Old /metrics page with charts deleted in PANT-1559.
- Embed: `src/app/app-shell.tsx:27` `embedJanus = initialEmbedJanus || searchParams.get("embed")==="janus"` hides NavHeader + KeyboardShortcuts; `?chrome=minimal` hides NowStrip; `src/app/layout.tsx:90` header `x-pantheon-embed: janus`.
- Routes alive: `/` (fallback "Today", `src/app/page.tsx` 301 lines, force-dynamic, reads store), `/pipeline` (+ funding-advisor.tsx), `/applied` (apply tally table by day/platform/status), `/engagements`, `/avenues`, `/profile*`, `/settings`, `/content`, `/evals`, `/apply`. Nav `src/app/nav-header.tsx:15-20`; sub nav `src/app/sub-nav.tsx` PIPELINE_LINKS.
- Theme tokens `src/app/brand-tokens.css`, classes `text-theme-*`, `bg-theme-ok-bg/warn/err` (TIER_STYLE page.tsx:56-60) → ready-made green/amber/red tokens.
- docs/next-gen-ui-spec.md references Janus shell on 3917 and an Ariadne re-audit gate.

## H. Sources

- custom-llm: `SourceConfig.kind:"custom-llm"` + settings.url/hint (types.ts:~344); routed in runner.ts `getSource(id) ?? customLlmSource`; `src/lib/sources/custom-llm-source.ts`, recipe cache `custom-source-recipe.ts` at `<dataDir>/custom-source-recipes/<id>.json`; headless chromium unless `settings.customAuth:"browser-session"` (+allowedOrigins/loginUrl via origins.ts resolveAllowedOrigins). LLM-only for rate/employmentType. Doc ARCHITECTURE.md:1871-1968.
- MCP `add_source` (`src/mcp/tools/ops.ts:493-515`: presetId, or sourceId+url+hint → addSourceView in `src/lib/sources/add-source.ts`), `test_custom_source` (`ops.ts:422`). Presets `src/lib/sources/source-presets.ts` (indeed, wttj, zoho-recruit, catalant, gun-io, shiny, btg, greenhouse, ashby, workable, contra, landing-jobs ...). Hand adapters: fractionaljobs, fractionus, fractionalfinders, gofractional, axialsearch, braintrust, ateam, wellfound, ladders, talenthop, jobgether, builtin, linkedin(-feed), himalayas/remotive/wwr (free-board-sources.ts).
- Live config sources (non-mail): braintrust, builtin, fractionaljobs, fractionus, fractionalfinders, axialsearch, linkedin, gofractional (portunus session), remotive, himalayas, weworkremotely, 4 faculty custom-llm; disabled ateam, wellfound, ladders, talenthop. linkedin-feed / email-alerts / applied-* / import gig source ids are not config sources.
- fractional.io: needs (a) confirm the site exists/what it is; if public listing pages → custom-llm or preset entry (config only, zero core) per boundary rule; if signed-in → browser-session + T3 tab per RULE 0; per-listing URL rule. Ladder relevance: fractional boards feed P1/P3.
- "Fully worked" per board (live, status=new & tier green & band≠out-of-band): linkedin-feed 288, email-alerts 95, himalayas 57, wellfound 8, weworkremotely 8, ladders 7, axialsearch 6, builtin 2, gofractional 1, <an employer careers source> 1; fractionaljobs/fractionus/fractionalfinders/braintrust 0. email-alerts last_seen 2026-12-04 (stale feed). Definition of "worked" must include skipped/ignored/archived and applied-elsewhere dedupe (application-check.ts / dedupe.ts).

## I. Tests and conventions

- vitest, `npm test` = `NODE_OPTIONS=--experimental-sqlite vitest run`; 59 `__tests__` dirs colocated. Store tests use `useTempDb("<name>")` + `at()` from `src/lib/store/__tests__/apply-store-helpers.ts` (e.g. apply-queue.test.ts). Queue: `src/lib/apply/__tests__/queue.test.ts`; daily apply: `src/scheduler/__tests__/`. Playwright e2e in `tests/e2e/` (fallback-page.spec.ts pins `/`).
- MCP: every tool needs a row in docs/mcp-setup.md table (`| \`name\` | read-only|write[, idempotent|open-world][, destructive] | ... |`) and `EXPECTED` entry in `src/mcp/__tests__/annotations.test.ts`; read-only iff name matches `^(list_|get_|explain_|open_|search_|audit_|propose_|suggest_|check_retainer_)`. Nothing in src/mcp may import src/app.
- DB migrations: additive `ensureColumn(db, table, col, type)` in `src/lib/store/db.ts`, CREATE TABLE IF NOT EXISTS in schema.ts; raw SQL only inside src/lib/store.
- `npm run eval:apply` required when apply engine changes (queue ordering arguably counts).
- Cross-cutting concern `documentation` (.pHive/cross-cutting-concerns.yaml): update ARCHITECTURE.md (Apply queue §2377+, Rate limits §2614, Match bands §86, Applications ledger §2817), docs/mcp-setup.md, skills .claude/skills/gigradar*/SKILL.md.
- Related epics (all complete): rank-buckets, rate-band-match-quality, gigs-picks-rank-by-score, graduated-auto-fire-trust, stale-pages-and-source-status (source login badge). No existing epic for pacing (WIP is unplanned/uncommitted in main checkout).

## J. INCONSISTENCY_RISK_SIGNALS

- Signal: vocabulary collision | Where: `src/lib/sources/ladders.ts`, ARCHITECTURE.md "Ladders" §1593, source id `ladders`, Ladders in PLATFORM_LABELS | Detail: "priority ladder" vs the Ladders job board (theladders.com) — "ladder" in code/UI/tool names will be ambiguous; consider "priority level"/"apply priority".
- Signal: vocabulary mismatch | Where: Tier (green/yellow/red), MatchBand, RankBucket, "tier" in submitPolicy per-tier overrides, scoreQueueCandidate "priority", P1-P4 | Detail: four overlapping ranking concepts; "tier" already means role-area color AND submit-policy override key; P-levels risk being called "tiers".
- Signal: vocabulary mismatch | Where: applications.channel, apply_queue.platform, apply_attempts.platform, analytics "platform" (= channel label else ATS else source), gigs.source_id, networking_opportunities.platform, accounts.platform, warm_leads.channel (outreach medium), Cardea CommsChannel | Detail: "board", "platform", "channel", "source" each mean ≥2 things; requirement's "discovery board" + "apply platform" must be pinned to canonical ids.
- Signal: data-shape drift | Where: live applications.channel | Detail: separators `>` `/` `tracker:` `web/` `sweep>` `email-lead>`, case variants, host vs id (fractionaljobs.io/fractionaljobs, a.team/ateam); 64 "unknown"; board_url/ats_url filled on ~2% → backfill must parse heuristically and will be lossy.
- Signal: hidden assumption | Where: user requirement "each application tagged with discovery board" | Detail: 553/919 applications sit on synthetic `linkedin-feed`, ~240 on `applied-*`; true discovery board is mostly unknown for history.
- Signal: unit mismatch | Where: rank-bucket.ts extractRate (no unit), normalizeRate (min, no hour↔year), payBand (max), pay_top (annual), ladder mixes hourly and annual units | Detail: ladder must be unit-aware per level and pick min vs max consistently (owner memory: "upper-midpoint of each job's posted band"); P2 membership differs 26 vs 222 gigs by min vs max.
- Signal: hidden assumption | Where: requirement "P1 ... (or unbanded)" | Detail: 65% of gigs have no rate and 84% no engagement type; "unbanded" + inferred type decides most placements; inference rules (title "fractional"/"interim", rate unit) must be explicit and explainable (gate-style reasons).
- Signal: unresolved tension | Where: live gate (the live full-time gate floor) vs the owner's lower P4 floor; WIP evictRedAndOutOfBand default true; auto-draft requires in-band | Detail: P4 and reverse-offer candidates are out-of-band by construction → pruned/never drafted unless ladder overrides band.
- Signal: posture mismatch | Where: T3 slot prompts + linkedin-queue.tsv vs core apply_queue | Detail: real apply ordering lives in user-layer prompts/TSV; core ladder alone won't change behavior; prompts also hardcode the owner's hourly and annual floors, which the ladder would duplicate.
- Signal: sequencing / merge risk | Where: /pantheon/code/gigradar dirty tree (pacing.ts, ApplyRankingConfig, daily-apply slots, queue.ts priority meta arg) | Detail: ladder work on origin/dev will conflict with or duplicate unlanded WIP.
- Signal: cross-platform ordering | Where: daily-apply.ts per-platform drain loop | Detail: global ladder order cannot hold when each platform drains fully in turn and LinkedIn has its own cap.
- Signal: group vs global | Where: GroupConfig.rankBuckets per group; ladder spans fractional+FT | Detail: ladder should be a top-level Config field (e.g. `Config.apply.priorityLadder`) not per group, or reconcile multi-group gigs (best level wins?).
- Signal: posture mismatch | Where: PANT-2986 DealFrame MCP API adapter vs requirement "DealFrame web app in owner's browser" + RULE 0 | Detail: two integration paths; API path needs DEALFRAME_API_KEY/TOOLS and was never run live; browser path means gigradar only stores/drafts/tracks and an agent drives app.dealframe.ai in a T3 tab.
- Signal: hidden assumption | Where: reverse-offer "small/mid companies" | Detail: no company size data in core; needs new signal source.
- Signal: data-model mismatch | Where: warm_leads.person_id NOT NULL, networking_opportunities.gig_key → applications | Detail: neither table can hold an un-applied, person-less company-level outreach candidate.
- Signal: core/user boundary | Where: CLAUDE.md boundary rule; the retainer figure, ladder thresholds, DealFrame | Detail: retainer amount, thresholds, CRM choice must be config; FunnelRegistry already supports swapping CRM by name.
- Signal: secrets/pay-floor | Where: ApplicationTerms "floors are private"; slot prompts "never write the owner's private pay floor anywhere" | Detail: ladder thresholds ARE pay floors in effect; charts/dashboard/MCP outputs/reasons must not leak them (propose_config_edit redacts pay floors as "[redacted]").
- Signal: removed surface | Where: requirement "dashboard chart" vs PANT-1559 deleted dashboard/metrics; ARCHITECTURE says T3 is main UI | Detail: decide placement (fallback `/`, `/pipeline`, `/applied`, or MCP App) and confirm fallback page scope rules (ARCHITECTURE.md:706-740 lists what `/` holds; e2e pins it).
- Signal: health semantics | Where: get_source_health = session readiness only; RULE 0 says headless 403/429/verification "says nothing about the site" | Detail: a red light from run_scan headless errors contradicts RULE 0; health must distinguish "headless blocked" from "board broken" and from "not worked in browser today".
- Signal: port default | Where: dashboard-health.ts default "3000" vs live 3917 | Detail: probes depend on GIGRADAR_DASHBOARD_PORT env.
- Signal: unverified entity | Where: requirement "fractional.io" | Detail: not found; may mean fractionaljobs.io (already a source, `fractionaljobs`).

## UNANSWERED_QUESTIONS

- Is fractional.io a real board (which URL, public or sign-in)? Or did the owner mean fractionaljobs.io / another site?
- Should the ladder drive the T3 slot prompts (rewrite user-layer scheduled tasks to call a gigradar tool), core runDailyApply, or both? Will LinkedIn-only slot runs ever apply to non-LinkedIn P1 gigs?
- Will the pacing WIP in /pantheon/code/gigradar be committed first (owner/other agent), and by whom?
- P2 (the owner's P2 annual threshold): compare posted min, max, or midpoint/upper-midpoint? Same for P1/P3 hourly.
- Unbanded full-time roles: P2 or P4? Unknown engagement type with no rate: which level, or none?
- Does the ladder gate what is eligible (anything below P4 not applied) or only order?
- DealFrame: API adapter (PANT-2986) or browser-only? What counts as "outreach sent" for tracking?
- Company-size source for "small/mid" (headcount threshold?).
- Health thresholds: what makes amber vs red; does "applied 0 today" on a board with no fit gigs count green?
- Chart location: fallback `/`, `/pipeline`, `/applied`, or a new route; embed view must show it.

## UTILITIES_AVAILABLE

- `withApplicationDimensions` / `computeApplicationAnalytics` (src/lib/metrics/) — multi-valued dimensions, platform labels.
- `platformForUrl` (src/lib/apply/queue.ts:455), `resolveJobUrl`/`applicationUrls` (job-url / applications.ts), PLATFORM_LABELS & ATS set (application-dimensions.ts:6-24), `src/lib/accounts/platforms.ts`.
- `effectiveEngagementType`, `normalizeRate`, `postedPayCeiling`, `matchProfiles` (gate.ts); `effectiveAnnualPostedPay`, `privatePayPriority` (apply/pay.ts); `computeMatchBand` (match-band.ts); `firstWholeWordMatch` (tiering.ts).
- `ClaimApplyItemInput.priority` hook (apply-queue.ts:236); WIP `scoreQueueCandidate`.
- `recordScanCycle`/`getLastScanCycle`; `tracker_runs` pattern; `raiseIssue`/`listIssues`.
- FunnelRegistry/FunnelAdapter + funnel ledger (src/lib/funnel, store/funnel.ts); people/company memory (store/people.ts); research dossiers (store/research.ts).
- `ensureColumn` migrations (store/db.ts); `useTempDb` test helper.
- Theme ok/warn/err tokens for lights.

## EXTERNAL_REFERENCES

- Web search "fractional.io fractional executive jobs marketplace" (2026-12-19): no fractional.io hit; closest fractionaljobs.io, gofractional.com, fractionus.com. https://www.gofractional.com/blog/8-best-sites-fractional-jobs
- docs/PANT-2986.md — DealFrame/Cardea funnel contract. docs/next-gen-ui-spec.md — Janus shell on 3917.

VALIDATION NOTE:
  Checked: DealFrame (existing in-repo adapter, not docs), fractional.io existence; no new libraries proposed (charting would add a dep or hand SVG — none present).
  Source: codebase-only + web (reason: fractional.io unknown to codebase). context7 not available in this session.
  Confidence: high for code/data findings; low for fractional.io identity and DealFrame live API/tool schema.
  Findings: no chart lib installed; DealFrame MCP tool names unverified live (PANT-2986 says "Live compatibility remains unverified").
