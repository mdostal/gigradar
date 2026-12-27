# Horizontal plan: pay levels and the top end

A map of what each layer needs overall. Order of work is in `vertical-plan.md`. Story numbers are `plt-NN`.

## 1. Layer Inventory

| Layer | In one line |
|---|---|
| L1 Sources and parsing | Keep the pay a posting states, and say which boards can search by pay |
| L2 Matching | Know the work type, notice doubtful pay, place every gig, re-place stored gigs |
| L3 Config | Accept new keys before anyone writes them |
| L4 Store | Three small tables and three added columns; all additive |
| L5 Queue and ranking | One position function, turns, a rising pay score, a queue that fills itself |
| L6 Pipeline and scheduler | Fill after a scan; drain in the same order as the preview |
| L7 MCP surface | Readiness, fill preview, honest batch, named warnings |
| L8 Runs and skill | Take work from core and nowhere else |
| L9 Reports and analytics | Market check, yield per source, standing measure |
| L10 Dashboard screens | Labels only |
| L11 Documentation | The design contract, tool table and glossary follow each change |

Untouched on purpose: the submit adapters, the browser engine, answer recall, inbox reading, the desktop packaging, and `effectiveEngagementType()`.

## 2. Per-Layer Requirements

### L1 Sources and parsing

- **Responsibility:** turn a listing into a gig without losing or inventing pay.
- **Key files:** `src/lib/sources/ladders-parse.ts:70` (shared pay parser), `src/lib/sources/public-job-search.ts:48` (Himalayas cards), `src/lib/board-mcp/search-filters.ts` (`salary_min`, `salary_required`), `src/lib/sources/job-boards.ts:289` (owner search pages).
- **Needs:** a figure of 10,000 or more followed by `k` is already in full. Himalayas cards keep a stated salary. A table lists each source as "can search by pay", "returns pay", both or neither. High-pay URLs are built only for boards whose filter was seen working in the visible browser.
- **Depends on:** L3 for the pay used in a search.

### L2 Matching

- **Responsibility:** decide type, pay state, gate and level, with a reason a person can read.
- **Key files:** `src/lib/matching/gate.ts:288,315,428`, `src/lib/matching/priority-level.ts:25`, `src/lib/matching/comp-detection.ts:9`, `src/lib/matching/tiering.ts:34`, `src/lib/matching/posted-pay.ts`.
- **Needs:** a new `inferEngagementType()` with a basis. Extra profiles for inferred types, never fewer. Causes that name the real problem. A provisional level for doubtful pay. A yearly upper limit, higher hourly and monthly limits, and a narrow text check. A pay basis read from the text.
- **Depends on:** nothing above it. Every other layer reads its output.

### L3 Config

- **Responsibility:** hold the owner's choices; reject what it does not know.
- **Key files:** `src/lib/config/schema.ts:420,446`, `src/lib/types.ts`, `src/mcp/tools/config.ts:99`.
- **Needs:** `apply.priorityLevels[].turnGroup`, `apply.queueFill`, `apply.payNotPostedBefore`, `apply.payCheck`, `apply.ranking.payAnchorHourly`, and a `search` section. All optional. Levels that share a turn group must be neighbors in the list. The config tool can edit `search`.
- **Constraint:** the schema is strict. A build that does not know a key rejects the whole config.

### L4 Store

- **Responsibility:** keep facts and state across restarts.
- **Key files:** `src/lib/store/schema.ts`, `src/lib/store/db.ts:359` (`ensureColumn()`), `src/lib/store/gigs.ts:111`, `src/lib/store/applications.ts:286`, `src/lib/store/apply-reservations.ts`.
- **Needs:** tables `matching_rules_runs`, `queue_fill_runs` and `apply_turns`; columns `applications.snapshot_json`, `source_runs.search_id` and `apply_reservations.in_order`.
- **Constraint:** no back-fill of applications. Old rows stay unknown.

### L5 Queue and ranking

- **Responsibility:** decide what goes next, the same way everywhere.
- **Key files:** `src/lib/apply/queue-ranking.ts:10`, `src/lib/store/apply-queue.ts:277,294`, `src/lib/apply/queue.ts:315,560`, `src/lib/apply/pacing.ts:361,431`, `src/lib/store/apply-reservations.ts:33,112`, `src/lib/apply/company-slots.ts:99`, `src/lib/apply/browser-report.ts:131`.
- **Needs:** dead rows skipped with a reason. One `levelPosition()`. A turn element after the position. A pay curve that never goes flat. Neutral unknown pay. Eviction that respects levels, and revival. Ceilings respected by the drain.
- **Depends on:** L2, L3, L4.

### L6 Pipeline and scheduler

- **Responsibility:** run scans and drains without a person.
- **Key files:** `src/lib/apply/runner.ts:639,700`, `src/scheduler/index.ts:397,753`, `src/scheduler/daily-apply.ts`.
- **Needs:** re-evaluate stored gigs when the rules version is old, then fill the queue after recording the scan. A failure in either never fails the scan. The auto-draft sort uses effective pay.
- **Depends on:** L2, L5.

### L7 MCP surface

- **Responsibility:** let an agent see and change what the owner can.
- **Key files:** `src/mcp/tools/apply.ts:78`, `src/mcp/tools/pacing.ts:50`, `src/mcp/tools/applications.ts:126`, `src/mcp/tools/board-health.ts:66`, `src/mcp/__tests__/annotations.test.ts`.
- **Needs:** `get_level_readiness` (read-only), `fill_apply_queue` (write, dry run by default), a batch that reports build, position and due searches but no score, and a `record_application` that names what is missing.
- **Constraint:** `readOnlyHint` must be accurate. Nothing here imports `src/app`.

### L8 Runs and skill

- **Responsibility:** do the work a person would do in the visible browser.
- **Key files:** `.claude/skills/gigradar-apply/SKILL.md`; the owner's own run prompts, which live outside this repository.
- **Needs:** stop on a missing or old build. Research, then reserve, then open the form. Open due high-pay searches. Pass every field `record_application` asks for. No ordering rules of its own.
- **Depends on:** L7.

### L9 Reports and analytics

- **Responsibility:** say what is happening and what is not known.
- **Key files:** `src/lib/analytics/scoreboard.ts:430`, `src/lib/metrics/application-dimensions.ts:75`, `src/lib/status/daily-report.ts`, `src/lib/daily/brief.ts:90`, `src/lib/daily/report-pacing.ts:95`.
- **Needs:** a rate that cannot pass 100%, intervals, facts read from the snapshot, yield per source, overdue searches, and the share of applications taken in level order.
- **Depends on:** L4 snapshots, L5 positions.

### L10 Dashboard screens

- **Responsibility:** show levels to the owner.
- **Key files:** `src/mcp/apps/ui/components/platformLevelChart.js:111`, `src/mcp/apps/views.ts:225`.
- **Needs:** labels for the new causes and for "pay not posted" and "check pay". No new screen.

### L11 Documentation

- **Key files:** `docs/ARCHITECTURE.md` (matching at 136, submit policy at 2252, queue at 2656), `docs/mcp-setup.md`, `docs/t3-integration.md`, `docs/public-job-search.md`, `.pHive/CONTEXT.md` (glossary).
- **Needs:** each story updates the lines that describe what it changed.

## 3. Cross-Layer Dependencies

**Gig to level (L1, L2, L4).** Sources feed the gate and the level rule. The stored level is a copy, so any rule change needs the re-evaluation in L4 or it has no effect.

**Level to position (L2, L3, L5).** A level is stored on the gig; a position is computed from config each time. Position is never stored, so a config change takes effect at once.

**Position to hand-out (L5, L6, L7).** Preview, reservation, claim, drain, company slots and filler all call the same position function. This is the seam most likely to drift.

**Hand-out to record (L7, L8, L4).** A reservation proves that work came from core. The snapshot proves what was sent. The standing measure joins the two.

**Config to every client (L3, L6, L7, L8).** Dashboard, scheduler and each MCP client load the same file. A new key is safe only when all of them run a build that knows it.

**Pay score to other issues (L5).** #658 reuses the pay curve. #668 reuses positions. #680 reuses the posted range.

## 4. Layer Map Diagram

```mermaid
graph TD
  accTitle: Layer Map Diagram
  accDescr: How sources, matching, config, store, queue, scheduler, MCP, runs and reports depend on each other
  L1[L1 Sources and parsing] --> L2[L2 Matching]
  L3[L3 Config] --> L1
  L3 --> L2
  L3 --> L5[L5 Queue and ranking]
  L2 --> L4[L4 Store]
  L4 --> L5
  L5 --> L6[L6 Pipeline and scheduler]
  L6 --> L4
  L5 --> L7[L7 MCP surface]
  L7 --> L8[L8 Runs and skill]
  L8 -->|reserve, record| L4
  L4 --> L9[L9 Reports and analytics]
  L5 --> L9
  L9 --> L7
  L7 --> L10[L10 Dashboard screens]
  L7 --> L11[L11 Documentation]
```

## 5. Scope Summary

About 45 to 60 files with tests, mostly small edits (writer's estimate). L5 carries the most risk, because it decides what is applied to and has several callers. L2 changes the most gigs at once. L4 is small but permanent. L1, L10 and L11 are light. No layer needs a new library or service.
