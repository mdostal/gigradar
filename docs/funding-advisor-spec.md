# GigRadar Module Spec: Business Funding, Grants & GovCon Advisor

> **Status:** Phase 1 Implemented (SQLite Store + Deterministic Strategy Engine + 12 MCP Tools)
> **Boundary Rule:** 100% generic OSS core — all user business profiles, regional catalogs, readiness records, and active pursuits live solely in the user's local SQLite store (`~/.local/share/gigradar/gigs.db`).

## 1. Purpose
Extend GigRadar beyond fractional/contract roles into a **Business Funding & GovCon Opportunity Engine** that helps solo founders and small technical teams discover, score, sequence, and track applications for:
- Federal, state, and local non-dilutive grants and matching funds (e.g., SBIR/STTR, state innovation & academic R&D programs)
- Low-interest SBA / CDFI microloans, working-capital lines, and grant bridge loans
- Refundable and nonrefundable business tax credits and R&D incentives
- Free GovCon procurement accelerators (APEX Accelerators, municipal SEB programs, state vendor registries)

## 2. Core User Journey
1. **Business & Project Profile (`funding_profiles`)**
   - Entity metadata: legal name, entity type, state/county/city, headcount, revenue band, NAICS codes, certifications, available match cash, and flexible project tracks.
2. **Opportunity Catalog (`funding_opportunities`)**
   - Normalized catalog keyed by unique `slug`: `jurisdiction` (`federal` | `state` | `local` | `regional`), `kind` (`grant` | `match-grant` | `loan` | `tax-credit` | `incubator` | `accelerator` | `govcon-support` | `contract`), funding range, cash-match percentage, repayment terms, deadlines, required prerequisites, stacking notes, and compliance watchouts.
3. **Deterministic Fit & Strategy Engine (`suggestFundingOptions`)**
   - Evaluates stored opportunities against the user's business profile, active project tracks, goal (`all` | `fastest-cash` | `non-dilutive` | `equipment-capex` | `rd-stack` | `govcon`), prerequisite readiness, and available cash match.
   - Surfaces concrete reasons, missing prerequisites, match-capital warnings, and stacking guidance.
4. **Reusable Readiness Vault (`funding_readiness_items`)**
   - Tracks cross-program compliance items (entity standing, E-Verify, SAM.gov UEI/CAGE, portal accounts, licenses/certifications, CPA reviews, academic partners) with status and expiration dates.
5. **Guided Pursuits & Advisor Coordination (`funding_applications` + `funding_application_people`)**
   - Tracks pursuits across `discovered` -> `evaluating` -> `prereqs` -> `drafting` -> `partner-outreach` -> `submitted` -> `awarded` / `declined` / `paused`.
   - Auto-populates prerequisite checklists and links program officers, APEX counselors, university PIs, and CDFI loan officers directly to GigRadar's `people` memory table.
6. **Decisions with Reasons (`funding_decisions`)**
   - Records where the owner stands on each opportunity (`undecided`, `pursue`, `parked`, `passed`) with reasons for, reasons against, open questions and what would reopen it. Append-only: a changed mind adds a row and the last one recorded stands.
   - Parked and passed opportunities leave `suggest_funding_options` rankings and come back in `setAside` with the reason, so a settled option is not pitched again but stays open to discussion.

## 3. MCP Tools (Phase 1)
- Read-only: `get_funding_profile`, `list_funding_opportunities`, `get_funding_opportunity`, `suggest_funding_options`, `list_funding_prereqs`, `list_funding_applications`
- Write (idempotent): `save_funding_profile`, `upsert_funding_opportunity`, `upsert_funding_prereq`, `start_funding_application`, `update_funding_application`
- Write (appends): `record_funding_decision`

## 4. Phased Roadmap
- **Phase 1 (Implemented):** Generic SQLite schema (`src/lib/store/funding.ts`), deterministic evaluator, 12 MCP tools (`src/mcp/tools/funding.ts`), and unit/annotation tests.
- **Phase 2 (Next):** Dashboard UI tab + `get_daily_brief` surfacing for upcoming grant deadlines, prerequisite blockers, and advisor follow-ups.
- **Phase 3 (Future):** Pluggable feed adapters (Grants.gov, SBIR.gov, state portals) and assisted narrative/outreach drafting from the career & project knowledge graph.
