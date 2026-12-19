# Research Brief — priority-ladder-and-platform-health

Technical-writer synthesis, 2026-12-19, from `docs/research-raw.md` (researcher, worktree at
origin/dev) plus writer spot-checks of the claims the design leans on (marked **[verified]**, with
the file and line). Requirement owner: the owner (user layer). Live data was read as aggregates only.

## 1. Summary

The owner wants six things: (1) owner-set application priority levels (his "ladder", P1-P4) that
order the apply queue and the 4x/day slot runs; (2) a reverse-offer outreach lane for full-time P4
roles at small and mid-sized companies; (3) apply tagging by discovery board and apply platform,
with a chart and a per-board daily health light in the embedded T3 page; (4) a per-board "fully
worked" signal and a check on the "fractional IO" board; (5) stuck applications raised as
high-priority flags, plus two ledger bugs (ignore without a reason, record_application losing
confirmation text and time); (6) a description-level fit read for re-marketed adjacent roles.

Headline: **almost none of this can be config-only today, and the biggest lever sits outside
core.** The live 4x/day slot runs are T3 scheduled-task prompts that read a user-layer TSV
(`<state-dir>/apply/linkedin-queue.tsv`, 897 rows, LinkedIn Easy Apply only), not
core's `apply_queue`. Core's daily drain never runs on the owner's host (no `apply.dailyDrainTime`). Rank
buckets cannot express the ladder. 65% of gigs have no rate and 84% have no engagement type.
Unlanded pacing/ranking WIP in the main checkout owns the natural plug point. There is no
per-source scan history, no company size field, and no chart library.

Tech stack: TypeScript, Next 15 / React 19, Tailwind 4, zod, `node:sqlite` store, vitest
(`npm test` with `--experimental-sqlite`), `tsc --noEmit`, Playwright e2e in `tests/e2e/`, MCP
server over stdio (`src/mcp/`). Single-user local install; owner data under `<state-dir>`.

## 2. Key files & surfaces

**Priority / ordering**
- `src/lib/store/apply-queue.ts:42` — `DRAIN_ORDER = has_draft DESC, pay_top DESC NULLS LAST, created_at ASC, id ASC`; `:235-236` `ClaimApplyItemInput.priority` hook (JS re-sort, DRAIN_ORDER as tiebreak); `:254-301` `claimNextApplyItem` (company caps after sort); `:194-212` `listApplyQueue` also in DRAIN_ORDER.
- `src/lib/apply/queue.ts:~215-220` — `nextApplyItem` passes a priority only when a profile has `privateFloor`; `:455-471` `platformForUrl()` (host-ish platform ids).
- `src/scheduler/daily-apply.ts:15-79` — `runDailyApply`, one claim per local day, drains **platform by platform**; `src/scheduler/index.ts:817-834` wires it only when `config.apply.dailyDrainTime` is set.
- `src/mcp/tools/apply.ts:~78` — `list_apply_queue` description hardcodes "draft first, then highest pay, then oldest".
- `src/lib/matching/rank-bucket.ts:30-102` — `extractRate` (`min ?? max`, no unit), first-match bucket per group; `src/lib/types.ts:442,469-494` rank-bucket types.
- WIP only in `/pantheon/code/gigradar` (dirty, 35 changed paths **[verified]**): `src/lib/apply/pacing.ts` (534 lines **[verified]**) `scoreQueueCandidate` (`:358-426`), `rescoreAndPruneApplyQueue` (evicts red/out-of-band by default), `DEFAULT_APPLY_PACING` (4 runs/day, 08/11/14/17), `ApplyRankingConfig` in `types.ts`/`schema.ts:330`, `queue.ts` priority gets a third `meta` arg.

**Rates and engagement type**
- `src/lib/types.ts:29,44-68,1095` — `EngagementType`, `EngagementProfile` (`minRate`, `privateFloor`, `rateUnit`), `Rate {min,max,unit}`.
- `src/lib/matching/gate.ts:284-289` `effectiveEngagementType()`; `:416-420` `postedPayCeiling()` (max); `:424-438` `normalizeRate()` (min, no hour↔year).
- `src/lib/apply/pay.ts:36` `privatePayPriority`, `effectiveAnnualPostedPay`; `src/lib/metrics/application-dimensions.ts:58-64` `payBand()` (max).
- `src/lib/matching/match-band.ts` `computeMatchBand()`.

**Fit and tiering (item 6)**
- `src/lib/matching/tiering.ts:47-58` **[verified]** — a `redKeywords` hit in the TITLE returns RED before any description keyword is read (only a `coreTitles` hit overrides it).
- `src/lib/matching/ai-verify.ts` + `src/lib/apply/runner.ts:350-410` **[verified]** — `aiVerify` runs only on groups the heuristic gate already matched, and can only downgrade green→yellow (`runner.ts:405`). It can never lift a red title.
- `src/lib/apply/runner.ts:603,686` and `src/lib/apply/autofire.ts:109` **[verified]** — red blocks inbox-lead drafting and auto-draft; auto-fire requires green. The flat tier is anchored to the primary group (`runner.ts:~390`).

**Applications and tagging (items 3, 5)**
- `src/lib/store/schema.ts:285` `applications` (one row per gig, one `channel` string).
- `src/lib/store/applications.ts:188-290` **[verified]** `recordApplication`: when a row already exists with a non-`unknown` channel, the retry branch (`:216-231`) fills only `sent_from`/`ats_url`/`board_url`/`tailored_resume_id` and returns. A new confirmation or a more precise `submittedAt` is dropped.
- `src/lib/store/gigs.ts:705-718` **[verified]** `setStatus(..., {note})` stores a reason; `setStatus(... "applied")` inserts an undated `unknown`-channel row (`application-stages.ts:95-100`).
- `src/mcp/tools/gigs.ts:512-538` **[verified]** — `update_gig_status` / `bulk_update_gig_status` accept an optional `reason`. `src/app/actions.ts:53-58` **[verified]** — the dashboard `updateGigStatusAction(key, status)` takes no reason.
- User layer `<state-dir>/import/sync-applications.mts:47-66` **[verified]** — calls `setStatus(key,"applied")` before `recordApplication({submittedAt: m.date})` (passes no confirmation), and `setStatus(key,"ignored")` with no note for skipped rows.
- `src/lib/metrics/application-dimensions.ts` `withApplicationDimensions` (multi-valued `string[]` dimensions, `PLATFORM_LABELS`, ATS set `:6-24`); `src/lib/store/apply-attempts.ts:342-358` `applyTally`; `src/lib/accounts/platforms.ts`.

**Health and coverage (items 3, 4)**
- `src/mcp/tools/ops.ts:221-240` `sourceHealth()` — session readiness + open issues + last cycle only.
- `src/lib/store/schema.ts:727` `scan_cycles` (only which sources were incomplete); `adapter_runs` (0 live rows); `src/scheduler/backoff.ts` (memory only); `tracker_runs` (good per-run outcome model).
- `src/lib/status/dashboard-health.ts` (dashboard probe only; default port 3000 vs live 3917).

**Stuck applications (item 5)**
- `src/mcp/tools/apply.ts:116-140` **[verified]** `report_browser_apply` statuses: `filled | needs-answer | rate-limited | budget`. No status for captcha, sign-in, blocked or form-tool failure.
- `src/mcp/tools/t3-apply.ts:143,187` `t3_apply_start` / `t3_apply_step` (a "started" signal exists for T3 applies).
- `needs_answer` tables (ARCHITECTURE.md §"Needs-answer inbox", 2787); `apply_queue` `parked` state; `issues` table (`schema.ts:649`, severity `warning|error` only, dedupe on `(source,title)`), surfaced as "Needs you" on `/`.

**Outreach (item 2)**
- `src/lib/funnel/{adapter,dealframe,workflow,cardea}.ts`, `src/lib/store/funnel.ts`, `scripts/funnel.ts`, `docs/PANT-2986.md` — DealFrame over its MCP API with two operator approvals (one-time codes in an interactive terminal); funnel tables are absent from the live DB; live compatibility is unverified.
- `src/lib/store/warm-leads.ts` (`person_id NOT NULL`), `networking_opportunities` (`gig_key` → `applications`), `src/lib/store/people.ts:157-292` companies, `src/lib/store/research.ts:59-72` dossiers. No company-size field anywhere.

**UI**
- `src/app/app-shell.tsx:27` `?embed=janus`; `src/app/layout.tsx:90`; theme tokens `bg-theme-ok-bg/warn/err` (`src/app/brand-tokens.css`).
- Routes alive: `/`, `/pipeline`, `/applied`, `/apply`, `/engagements`, `/avenues`, `/profile*`, `/settings`, `/content`, `/evals`. `/metrics` and `/config/rank-buckets` were removed in PANT-1559 (ARCHITECTURE.md:706-740).
- `package.json`: no chart library.

**Sources (item 4)**
- `src/lib/sources/fractionaljobs.ts` (source id `fractionaljobs`, `fractionaljobs.io`), `custom-llm-source.ts`, `add-source.ts`, `source-presets.ts`; MCP `add_source`, `test_custom_source`.

## 3. Patterns & conventions

- **Core/user boundary:** every owner number, label, threshold, pitch text and retainer amount goes in `Config` (stored encrypted at `<state-dir>/data/gigradar/config.json` **[verified: encrypted envelope]**); core ships zero owner data. Adding a board should be config (`add_source`, custom-llm) and never a core edit.
- **Explainable verdicts:** gate, tier and bucket results carry one reason per rule (`gate.ts`, `tiering.ts`, `rank-bucket.ts`). Nothing is silently dropped. A priority-level assignment should follow this pattern.
- **Sparse per-group results:** `aiFlags`, `matchedRankBuckets` only hold groups that opted in.
- **Additive migrations:** `ensureColumn()` in `src/lib/store/db.ts` plus `CREATE TABLE IF NOT EXISTS` in `schema.ts`; columns added later go in both places. Raw SQL only inside `src/lib/store`.
- **Store tests:** `useTempDb()` + `at()` (`src/lib/store/__tests__/apply-store-helpers.ts`), colocated `__tests__`.
- **MCP:** every tool needs a docs/mcp-setup.md row and an `EXPECTED` entry in `src/mcp/__tests__/annotations.test.ts`. Read-only iff the name matches `^(list_|get_|explain_|open_|search_|audit_|propose_|suggest_|check_retainer_)`. `src/mcp` never imports `src/app`.
- **Owner approval for config edits:** `propose_config_edit` (pay floors redacted as `[redacted]`).
- **Per-run outcome rows:** `tracker_runs` (`ok|partial|parse-failed|needs-sign-in|needs-human|failed`) is the model for a per-board scan-run row.
- **Multi-valued analytics dimensions** already exist (`application-dimensions.ts`), so multi-tagging fits without a schema rewrite of analytics.

## 4. Constraints

- **Core/user boundary** (CLAUDE.md): ladder thresholds, the retainer figure, the pitch wording, health thresholds and DealFrame as the CRM choice all live in config or owner content.
- **Submit policy untouched:** every submission gigradar sends goes through `evaluateAutoFire()` + `attemptSubmit()`; ordering must not bypass caps, kill switch, dry run or the `autofire_decisions` log. `check_submit` stays advisory.
- **Secrets:** never echo resolved values; `DEALFRAME_API_KEY` stays an `env:` reference.
- **Private pay floors:** the ladder thresholds act as pay floors. They must not leak into MCP outputs, chart labels, reasons shown to third parties or GitHub issues (slot prompts already say "never write the private pay floor anywhere").
- **RULE 0:** signed-in sites (DealFrame web app, boards, forms) are worked only in the owner's visible T3 tab. A headless 403/429/verification/timeout says nothing about a site, so a health light must not turn red from headless scan errors alone.
- **Verification gates:** `npm test`, `npm run typecheck`; `npm run eval:apply` when the apply engine or queue ordering changes.
- **Documentation concern** (`.pHive/cross-cutting-concerns.yaml`): update ARCHITECTURE.md (Match bands §86, Apply queue §2377, Rate limits §2614, Needs-answer §2787, Applications ledger §2817), docs/mcp-setup.md, `.claude/skills/gigradar*/SKILL.md`.
- **Public tracking:** stories go to Multica and GitHub with no personal data (no owner thresholds, names, companies or retainer figure).
- **Data integrity:** a gig's `url` is always the real listing page; unknown fields stay unknown (no fabricated board or size).

## 5. Risks

| Sev | Risk | Evidence |
|---|---|---|
| high | A core ladder changes nothing live unless the T3 slot-run prompts are rewritten to read order from gigradar; those prompts also hardcode their own floors and ordering. | research-raw §TOP-1; `linkedin-queue.tsv` priority column is "-" on every row |
| high | Merge conflict or two competing priority mechanisms with the unlanded pacing WIP (`pacing.ts`, `ApplyRankingConfig`, priority `meta` arg). | main checkout dirty tree |
| high | P4 and reverse-offer gigs are out-of-band under the live full-time gate floor: never auto-drafted, and evicted by WIP `evictRedAndOutOfBand: true`. | research-raw §TOP-6, §C |
| high | Placement for most gigs rests on inference: 65% have no rate, 84% have no engagement type. Wrong inference sends gigs to the wrong level. | live DB counts |
| medium | Min vs max changes P2 membership 26 vs 222 gigs; four existing helpers disagree (min, max, annual). | `normalizeRate` vs `payBand` vs `pay_top` |
| medium | Daily drain goes platform by platform, so a cross-platform priority order cannot hold. | `daily-apply.ts:15-79` |
| medium | Historical discovery board is mostly unknowable (553/919 on synthetic `linkedin-feed`, ~240 on `applied-*`); backfill is lossy. | research-raw §D |
| medium | Channel strings are messy (`>` `/` `tracker:` prefixes, case, host vs id); board/ats URL filled on ~2%. | research-raw §D |
| medium | Health from headless errors would contradict RULE 0 and produce false reds. | `ops.ts:221-240`, RULE 0 |
| medium | DealFrame API adapter (PANT-2986) is unverified live and needs an interactive terminal for consent; the requirement and RULE 0 point to the browser. | `docs/PANT-2986.md` |
| medium | Adjacent-role fix needs a core change: `aiVerify` cannot lift a red title, and the flat tier anchors to the primary group, so a config-only `adjacent` group does not unblock drafting. | `tiering.ts:54-58`, `runner.ts:405,603,686` |
| low | "ladder" collides with the Ladders board (`src/lib/sources/ladders.ts`, source id `ladders`). | ARCHITECTURE.md §1593 |
| low | No chart library; adding one grows the bundle; hand SVG is cheap at this data size. | `package.json` |
| low | The stated stopgap files are not present yet: the stuck-applications stopgap file in `<state-dir>/apply/` and `<state-dir>/outreach/` (directory missing) **[verified 2026-12-19]**. A parallel lane may create them. | filesystem check |

## 6. Open questions

Most of these can be settled from evidence and the owner's stated rules; the design discussion
answers them. These are the ones the brief could not close:

1. Is "fractional IO" fractionaljobs.io (already source `fractionaljobs`) or a different site? A board lane is checking; no `fractional.io` board was found by web search.
2. Who lands the pacing WIP in `/pantheon/code/gigradar`, and when? (A dispatcher/orchestrator question, not one for the owner.)
3. Which route does the GH #471 / PANT-3053 T3 page embed? The chart and lights must render there.
4. What signal gives company size for "small and mid-sized" (headcount threshold, source)?
5. Does the T3 apply lane leave a reliable "started" marker for non-LinkedIn and browser applies (`t3_apply_start` exists; slot runs use a JS script instead)?
6. What exactly reproduces the record_application loss? The writer's read: an earlier `setStatus("applied")` or the user-layer sync creates the row first; a later `record_application` then hits the early-return retry branch (`applications.ts:216-231`), which drops confirmation and keeps the earlier timestamp. A date-only `submittedAt` from the TSV sync becomes midnight UTC (the previous evening in a US timezone). This needs a failing test before the fix.

## 7. Recommendation (writer's synthesis)

Build one generic `apply priority levels` config with unit-aware rate tests, explicit
engagement-type inference and an "unbanded" switch per level. Plug it in as the top-order term of
the WIP `scoreQueueCandidate` after that lands. Expose ladder-ordered batches over MCP and rewrite
the slot-run prompts to read them. Persist per-source scan runs and per-board apply outcomes under
one canonical board id. Treat stuck applications and the two ledger bugs as the first, smallest
slice, since they have the fastest owner payoff.

## inconsistency_risk_signals

- Signal: vocabulary collision | Where: `src/lib/sources/ladders.ts`, source id `ladders`, ARCHITECTURE.md §1593, `PLATFORM_LABELS` | Detail: "priority ladder" vs the Ladders job board; use "priority level" / `apply.priorityLevels` in code and UI.
- Signal: vocabulary mismatch | Where: Tier (green/yellow/red), MatchBand, RankBucket, `submitPolicy` per-tier overrides, WIP `scoreQueueCandidate` "priority", P1-P4 | Detail: four ranking concepts overlap and "tier" already means two things; P-levels must not be called tiers.
- Signal: vocabulary mismatch | Where: `applications.channel`, `apply_queue.platform`, `apply_attempts.platform`, analytics "platform", `gigs.source_id`, `accounts.platform`, `warm_leads.channel`, Cardea CommsChannel | Detail: "board/platform/channel/source" each mean two or more things; "discovery board" and "apply platform" need canonical ids.
- Signal: data-shape drift | Where: live `applications.channel` | Detail: `>`/`/`/`tracker:` separators, case and host-vs-id variants, 64 `unknown`; URLs filled on ~2%; backfill is heuristic and lossy.
- Signal: hidden assumption | Where: requirement "each application tagged with discovery board" | Detail: 553/919 sit on synthetic `linkedin-feed`, ~240 on `applied-*`; the true discovery board is mostly unknown for history.
- Signal: unit mismatch | Where: `rank-bucket.ts` extractRate, `normalizeRate` (min), `payBand` (max), `pay_top` (annual) | Detail: levels mix hourly and annual units; min vs max changes P2 by 26 vs 222 gigs; owner rule "upper-midpoint of each job's posted band".
- Signal: hidden assumption | Where: requirement "P1 … or unbanded" | Detail: 65% no rate, 84% no engagement type; inference rules decide most placements and must be explainable.
- Signal: unresolved tension | Where: the live full-time gate floor vs the owner's lower P4 floor; WIP `evictRedAndOutOfBand: true`; auto-draft requires in-band | Detail: P4 and reverse-offer candidates are out-of-band by construction.
- Signal: posture mismatch | Where: T3 slot prompts + `linkedin-queue.tsv` vs core `apply_queue` | Detail: real apply ordering lives in user-layer prompts that hardcode the owner's hourly and annual floors, which the ladder would duplicate.
- Signal: sequencing / merge risk | Where: `/pantheon/code/gigradar` dirty tree | Detail: ladder work on origin/dev conflicts with or duplicates unlanded pacing WIP.
- Signal: cross-platform ordering | Where: `daily-apply.ts` per-platform drain | Detail: a global order cannot hold when each platform drains fully in turn.
- Signal: group vs global | Where: `GroupConfig.rankBuckets` | Detail: ladder spans fractional + FT, so it should be top-level config, or multi-group gigs need a "best level wins" rule.
- Signal: posture mismatch | Where: PANT-2986 DealFrame MCP API adapter vs RULE 0 and the browser lane | Detail: two integration paths; the API path was never run live and needs terminal consent.
- Signal: hidden assumption | Where: reverse-offer "small/mid companies" | Detail: no company-size data in core.
- Signal: data-model mismatch | Where: `warm_leads.person_id NOT NULL`, `networking_opportunities.gig_key → applications` | Detail: neither table can hold an un-applied, person-less company-level candidate.
- Signal: core/user boundary | Where: CLAUDE.md; the retainer figure, thresholds, DealFrame, pitch wording | Detail: all must be config or owner content; FunnelRegistry already swaps CRMs by name.
- Signal: private data leak | Where: ApplicationTerms "floors are private"; `propose_config_edit` redaction | Detail: level thresholds are pay floors in effect; charts, MCP outputs, reasons and GitHub issues must not show them.
- Signal: removed surface | Where: requirement "dashboard chart" vs PANT-1559; ARCHITECTURE.md:706-740 scope of `/`; `tests/e2e/fallback-page.spec.ts` | Detail: chart placement must respect the fallback-page scope and the T3 embed.
- Signal: health semantics | Where: `get_source_health` = session readiness; RULE 0 | Detail: red from headless errors contradicts RULE 0; distinguish "headless blocked", "board broken" and "not worked in the browser today".
- Signal: hidden assumption | Where: item 6 "lane adds an `adjacent` group with aiVerify" | Detail: `aiVerify` only runs on gigs the heuristic already matched and only downgrades green→yellow; the flat tier anchors to the primary group, so the config lane alone does not lift red titles.
- Signal: unresolved tension | Where: item 5 "ignorable WITH a reason" vs `update_gig_status` (reason optional) and `updateGigStatusAction` (no reason) | Detail: the core MCP path already stores a reason; the loss is in the dashboard action and the user-layer sync, so "required" vs "available" needs pinning.
- Signal: port default | Where: `dashboard-health.ts` default 3000 vs live 3917 | Detail: probes depend on `GIGRADAR_DASHBOARD_PORT`.
- Signal: unverified entity | Where: requirement "fractional IO" | Detail: not found; may mean fractionaljobs.io (already source `fractionaljobs`).

## Cross-cutting concerns

`documentation` applies to nearly every story (config schema, apply queue order, MCP tools, the
ledger, skills). The ARCHITECTURE sections to touch are listed under Constraints.

## Validation note

```
VALIDATION NOTE:
  Checked: DealFrame (in-repo adapter and docs/PANT-2986.md, not live docs); "fractional.io" existence (web);
           writer spot-checks of tiering.ts, ai-verify/runner.ts, applications.ts, gigs.ts setStatus,
           mcp gigs/apply/t3-apply tools, app/actions.ts, user-layer sync-applications.mts, stopgap paths.
  Source: codebase-only + web (fractional.io unknown to the codebase). context7 not available.
  Confidence: high for code and data findings; low for the fractional.io identity and the DealFrame live API.
  Findings: no chart library installed; DealFrame MCP tool names unverified live; the live config is an
            encrypted envelope, so live group facts come from research-raw, not a fresh read.
```
