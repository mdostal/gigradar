# Next-Gen GigRadar UI Specification

> **Ticket:** `PANT-2596` (Stage 3 of `PANT-2592`)  
> **Inputs:** Ariadne Live UI Audit (`PANT-2593`), Contracts/Engagements Store & PDF Engine (`PANT-2594`), E-Sign/Billing/MCP Tools (`PANT-2595`), Cross-God Contracts (`PANT-2598`, `PANT-2599`, `PANT-2600`), Operator T3 Plugin Requirement (2026-12-14).  
> **Consumers:** `PANT-2597` (Implementation + Ariadne Re-Audit), `PANT-2598` (Cardea), `PANT-2599` (Janus Shell).

---

## 1. Executive Summary & Architectural Mandate

This specification defines the unified Next-Gen GigRadar UI for two co-equal delivery targets:

1. **Primary Interactive Workbench — TRUE T3 Code Plugin:**
   - First-class **MCP Apps** (`ui://gigradar/*.html` via `@modelcontextprotocol/ext-apps`) rendered inline in T3 Code threads across desktop, web, and mobile, plus native T3 workspace panel/surface integration (`t3/gigradar-plugin.json`).
   - All browser-driven apply flows use **T3's shared shadow-focus browser** (`preview_open` with `open: false`, `preview_act`, `t3_preview_close`, relayed via `t3_apply_start` / `t3_apply_step`). **Zero external OS window or tab focus-stealing.**
2. **Web / Janus Shell Surface (`http://gigradar.localhost`, `gigradar-dashboard.service`):**
   - A 720px-first Next.js UI that collapses the current 11 fragmented routes into **5 focused surfaces** + **1 persistent Now/Today Command Strip** + **1 Declarative Plugins & Assistants Dock**.
   - Supports **Janus Shell chrome-free embed mode** (`?embed=janus` / `X-Pantheon-Embed`) without duplicating navigation chrome.
   - Preserves host-only local fallback actions (Capture Login, Gmail OAuth, verification co-pilot, kill switch, offline read-only view).

> **Target Correction from `PANT-2593`:** GigRadar serves at `http://gigradar.localhost` (`gigradar-dashboard.service`; PANT-4783). Port `8730` serves Fama and must not be referenced as GigRadar's dashboard target.

---

## 2. Ariadne Audit Baseline & Quantitative Acceptance Targets (`PANT-2593`)

Every structural decision in this spec directly remediates a measured failure from Ariadne's 2026-12-14 crawl (`1440×900`, `720×900` T3 split, `390×844` mobile):

| Baseline Finding (`PANT-2593`) | Root Cause | Next-Gen Spec Remediation | Target Verification (`PANT-2597`) |
| --- | --- | --- | --- |
| **`/` score 64:** 321 controls, 105 fields, 20 sections, 15× duplicate labels ("Enabled", "Custom (LLM)", "Gmail digest"), 14 unlabelled fields | `/` acts as a monolithic settings dump | Move all settings to `/settings` (tabbed); `/` becomes the lightweight **Today** pulse surface; every control gets a unique accessible `<label>` / `aria-label` | `/` score ≤ 22; 0 unlabelled fields; 0 duplicate control labels |
| **`/apply` page length:** 4 Needs-You lists buried 28 screens down at 720px (36 screens on mobile) after 150 cover-letter cards | Unpaginated cover-letter dump above actionable queues | Elevate **Needs-You** to the top of `/` (Today) and `/pipeline?tab=apply`; paginate cover letters (default 20/page) with search & status filters | Needs-You visible above the fold at `720×900` and `390×844` |
| **`/applied` score 60:** 788 full cards, 64% empty fields, 257k px tall (457k mobile), 815 controls, no search/filter/paging | Renders every historical row as an expanded card with empty placeholders | Consolidate into `/pipeline?tab=applied` as a compact table/row list with server-side search, status filter, pagination (25/page), and omitted empty fields | Page height ≤ 3,500 px at default page size; ≤ 60 controls |
| **`/profile` bloat:** 30.6 MB HTML, 141k DOM nodes, 2,875 disclosures, no search | Full career graph and all sub-views serialized eagerly in one SSR payload | Tabbed `/profile` (`Graph`, `Recordings`, `Interviews`, `Growth`, `Review`) with lazy tab loading, search-first graph queries, and paginated/virtualized node lists | Initial HTML < 500 KB; DOM nodes < 3,000 |
| **`720×900` T3 split = desktop squeezed:** Nav wraps to 2 rows (145px chrome), tables overflow, scores within 1pt of 1440px | Desktop-first layout with no split-pane breakpoint | **720px-first layout rules:** single-row top bar ≤ 48px, Now strip ≤ 44px, card-stack table collapse below 768px, slide-over detail pane | Total top chrome ≤ 92px at `720×900`; zero horizontal overflow |
| **Contrast failures:** 1,869 light failures (`brand-*` chrome tokens like `#34d399` on light bg = 1.73:1); 45 dark failures (incl. `/profile-assist` heading 1.05:1) | Dark-chrome `brand-*` utilities used on light content surfaces | **Phase 0 Token Fix (prerequisite):** forbid `brand-*` on content surfaces; enforce WCAG AA (`≥ 4.5:1` text, `≥ 3:1` UI/large text) across light & dark for all 5 themes | **0** `ariadne contrast` axe-core failures in light & dark |
| **Overall Ariadne Forecast** | Avg complexity `28.7`; 7 heavy screens | 5 surfaces + Now strip + responsive dock | Avg complexity **20–23** across all 3 viewports; heavy screens **≤ 1**; **0** dead ends |

---

## 3. Phase 0: Design Tokens & Contrast Contract (Prerequisite)

Before building new views, fix `src/app/globals.css` and `src/app/themes/*.css` (`radar`, `editorial`, `terminal`, `signal-deck`, `signal-desk`):

1. **Strict Chrome vs. Content Token Boundary:**
   - `brand-*` tokens (`--color-brand-bg`, `--color-brand-accent: #34d399`, etc.) are restricted exclusively to dark-navy top-level chrome (`bg-brand-bg`).
   - All page surfaces, cards, tables, badges, and buttons MUST use semantic theme tokens (`theme-page-bg`, `theme-surface`, `theme-surface-raised`, `theme-text`, `theme-text-dim`, `theme-accent`, `theme-accent-ink`).
2. **WCAG AA Semantic Status & Tier Tokens:**
   - Replace raw `#34d399` / `#22c55e` / `#eab308` text-on-light usages with accessible foreground/background pairs (e.g., light mode emerald-800 `#065f46` on emerald-50 `#ecfdf5` ≥ 7:1; amber-900 `#78350f` on amber-50 `#fffbeb` ≥ 8:1; red-800 `#991b1b` on red-50 `#fef2f2` ≥ 6.5:1).
   - Fix dark-mode heading contrast on `/profile-assist` (and any migrated views) so headings always bind `text-theme-text` (`≥ 7:1`).

---

## 4. Information Architecture & Route Consolidation

Collapse the 11 legacy routes into **5 primary surfaces** with clean redirects from legacy paths so existing bookmarks and links never 404:

```mermaid
flowchart TB
    NOW["Persistent Now / Today Command Strip (<= 44px)"]
    NOW --> S1["1. Today (/)"]
    NOW --> S2["2. Pipeline & Apply (/pipeline)"]
    NOW --> S3["3. Engagements & Contracts (/engagements)"]
    NOW --> S4["4. Profile & Recordings (/profile)"]
    NOW --> S5["5. Settings & Connections (/settings)"]
    NOW -.-> DOCK["Declarative Plugins & Assistants Dock (Push / Overlay / Sheet)"]
```

| New Surface | Route | Legacy Routes Consolidated / Redirected | Primary Purpose |
| --- | --- | --- | --- |
| **Today** | `/` | `/` (overview only; settings moved out) | Daily pulse, Needs-You queue, upcoming calls, urgent replies, retainer/invoice alerts |
| **Pipeline & Apply** | `/pipeline` | `/pipeline`, `/apply`, `/applied`, `/content`, `/evals`, `/gigs/[key]/interview` | Stage-tabbed gig pipeline, T3 side-by-side apply workbench, Grants vs. Track-Only Loans |
| **Engagements** | `/engagements` | *(New domain from `PANT-2594`/`PANT-2595`)* | Active retainers, versioned contracts, inline bracket editor, PDF preview, e-sign, hour caps, invoices, obligations |
| **Profile & Recordings** | `/profile` | `/profile`, `/profile/growth`, `/profile/interview`, `/profile/review`, `/profile-assist` | Experience Graph, unified Recordings Inbox (Circleback/Fathom/Loom), Career Interviews, Skill-Bridge |
| **Settings** | `/settings` | Settings sections extracted from `/` | Connections (Capture Login, Gmail OAuth), Sources, Submit Policy & Kill Switch, Schedule, Keys |

---

## 5. Surface-by-Surface Specification

### 5.1 Persistent "Now / Today" Command Strip

Replaces the legacy sync status bar across all 5 surfaces (and renders as the top header in the `open_now` MCP App). Max height **44px** at `720×900` and `1440×900`; wraps cleanly into a 2-line compact bar at `390×844`.

| Slot | Data Source | Behavior / Interaction |
| --- | --- | --- |
| **Live Local Clock + TZ** | Client `Intl.DateTimeFormat` (1-min tick) | Displays `HH:MM TZ` (e.g., `14:35 CST`) |
| **Next Call Countdown** | Calendar + Cardea (`PANT-2598`) | `In 18m · Client Name` pill; click opens **Cardea Pre-Call Dossier & 1-Click Opener/Cheatsheet** in the Assistants Dock |
| **Retainer / Invoice Alerts** | `detectEngagementDrift()` + `getRetainerBurn()` (`PANT-2594`) | Compact badge (`1 cap ≥75%`, `1 drift`, `1 overdue`); click navigates to `/engagements?filter=alerts` |
| **Today's Apply-Pacing Gauge** | `get_daily_brief` / `autofire` daily cap | Mini progress pill (`3 / 8 applied today`) with submit-policy mode indicator (`manual`/`on-approval`/`graduated`/`auto`) |
| **Urgent Replies** | `list_inbox_mail` / Cardea front-desk | Unread count badge; click opens filtered Needs-You drawer |
| **Assistants Dock Toggle** | Local UI state | Opens/closes the Plugins & Assistants Dock (shows active plugin health dot) |

### 5.2 Surface 1 — Today (`/`)

- **Top Band (Above the Fold at `720×900`):** **Needs-You Queue** (open verification challenges, pending draft approvals, unanswered interview/client replies, contract/invoice approval gates). Capped at 10 visible rows with "View all" pagination.
- **Middle Band (2-col at `≥ 1280px`, 1-col stack at `≤ 1279px`):**
  - *Upcoming Calls & Dossiers:* Next 3 scheduled calls with Cardea vetting status (`untrusted` badge on external text) and 1-click "Open Prep / Opener".
  - *Active Retainer Pulse:* Summary of active engagements with hour-cap bars and any active `drift_flags`.
- **Bottom Band:** Today's Top Shortlist Picks (top 5 green/high-tier gigs) with 1-click "Open in T3" / "Apply in T3 Shadow Browser".

### 5.3 Surface 2 — Pipeline & Side-by-Side Apply (`/pipeline`)

Organized as **Stage Tabs + Split/Slide-Over Detail Pane** (never full-page card dumps):

- **Tabs:** `Shortlist` · `Apply Queue` · `Applied` · `Interviews` · `Funding Advisor` · `Content & Evals`
- **Compact Table / Row Spec:**
  - Server-side search, source filter, tier filter, and pagination (default `25` rows/page).
  - Omit empty fields completely (fixes `/applied`'s 64% empty-field bloat).
  - At `≤ 768px` (including `720×900` T3 split), table rows collapse into 2-line structured list items; clicking any row opens the **Detail Slide-Over** (JD, verbatim per-rule gate reasons, tailored resume diff, draft editor, interview prep/round notes).
- **T3 Shadow-Focus Side-by-Side Apply Workbench:**
  - Triggered from `Apply Queue` or any gig detail.
  - Invokes `t3_apply_start` / `t3_apply_step` in T3's background preview tab (`open: false`).
  - Only reveals the tab (`open: true`) on explicit handoff (CAPTCHA, sign-in, emailed code) or final review when `Config.submitPolicy` holds a filled form.
  - Every submission routes through `evaluateAutoFire()` / `attemptSubmit()` (respecting kill switch, daily cap, dry run, and audit log).
- **Funding Advisor — Strict Grants vs. Track-Only Loans Separation:**
  - Two visually and behaviorally distinct sub-lanes inside `Funding Advisor`:
    1. **Non-Dilutive Grants:** Full pipeline actions (Shortlist, Draft, Apply).
    2. **Debt / Loans (Track-Only by Default):** Clearly badged `TRACK-ONLY`. Draft and Apply controls are **disabled by default**. Enabling draft/apply for a specific loan requires an explicit per-item operator opt-in confirmation ("Unlock loan drafting — acknowledge debt obligation"), recorded in audit metadata.

### 5.4 Surface 3 — Engagements, Contracts & Invoices (`/engagements`)

Directly backed by `PANT-2594` (`src/lib/store/engagements.ts`, `src/lib/contracts/`) and `PANT-2595` (`src/mcp/tools/engagements.ts`):

- **Engagement List & Active Client Cards:**
  - Filterable by `status` (`prospect`, `active`, `month_to_month`, `paused`, `ended`).
  - Each card shows: Client Name, status badge, monthly fee, **Retainer Hour-Cap Bar** (`used / monthly_hours_cap hrs`, amber at `≥ 75%`, red at `≥ 95%` with 1-click "Stage Change Order / Overage Notice"), latest contract status badge (e.g. `Signed MSA` · `Continuation Draft`), and `drift_flags[]` pills (e.g. `missing_continuation_addendum`, `rate_mismatch`, `overdue_invoice`, `overdue_obligation`).
- **Engagement Detail Workspace (4 Sub-Tabs):**
  1. **Contracts & Bracket Editor:**
     - Versioned list (`msa`, `sow`, `retainer_continuation`, `change_order`) with status (`draft`/`review`/`sent`/`viewed`/`signed`/`superseded`).
     - **Inline Typed Bracket Editor:** Parses `{{bracket}}` placeholders from `source_md_path` / `brackets_json`. Shows live unresolved-bracket count; **"Render PDF"** and **"Send for Signature"** buttons are **hard-disabled** if any bracket is unresolved (matching `compileContractMarkdownOrThrow()`).
     - **PDF Preview:** Renders compiled PDF (`render_contract_pdf`) inline with version hash and signature block preview.
     - **E-Sign State & Send:** Supports DocuSeal (`DocuSealESignProvider`) and manual "Upload Signed PDF" (`ManualESignProvider`). Sending for signature requires **Consus/Votum human-approval gate** (`PANT-2600`, fail-closed).
  2. **Time & Retainer Cap:**
     - Quick-log form (`hours`, `category`: `maintenance`/`bugfix`/`feature`/`advisory`, `billable_mode`: `included`/`change_order`/`overage`, `summary`) calling `log_engagement_time`.
     - Period selector (`YYYY-MM`) with burn chart and 75%/95% guardrail status.
  3. **Invoices & Reconciliation Ledger:**
     - Synced ledger (`list_invoices`, `sync_invoices`) across `stripe`, `wave`, `manual`.
     - Shows `invoice_number`, `period_ym`, `amount_cents`, `status` (`draft`/`sent`/`viewed`/`paid`/`overdue`/`void`), `payment_url`, and `drift_flags[]`.
     - Auto-drafted monthly invoices on `billing_day` land in `draft` and **never auto-send** without explicit operator / Votum approval.
  4. **Obligations & Portfolio Exchange Checklist:**
     - Tracks `contract_obligations` (`review`, `testimonial`, `case_study`, `referrals`, `logo_rights`) with `due_date`, `status`, and `evidence_url`. Overdue items surface in both the card and the Now strip.

### 5.5 Surface 4 — Profile, Recordings & Growth (`/profile`)

Eliminates the 30.6 MB HTML / 141k DOM node bottleneck by splitting into lazy-loaded tabs:

1. **Experience Graph:** Search-first interface (`search_career_graph`) with paginated/virtualized node list (default 25 nodes) and on-demand node detail drawer.
2. **Recordings Inbox:** Unified feed for **Circleback**, **Fathom**, and **Loom** adapters — filterable by source, date, and linked gig/engagement; supports 1-click "Link to Engagement / Log Call Time" and "Extract Experience Nodes".
3. **Career Interviews:** Live multi-turn interview launcher and history (`list_career_interviews`, `start_career_interview`).
4. **Skill-Bridge & Growth:** Knowledge gaps (`get_knowledge_gaps`), cross-knowledge proposals, and deep-dive questions.
5. **Consolidation Review:** Episode consolidation review queue.

### 5.6 Surface 5 — Settings & Connections (`/settings`)

Moves all 20 configuration sections off `/` into 5 clean tabs, with unique accessible labels on every field:
- `Connections` (Capture Login, Gmail OAuth, Google Capture, source session health)
- `Sources` (enable/disable, settings with raw `env:` refs only — never resolved secrets)
- `Submit Policy & Kill Switch` (`Config.submitPolicy` modes `manual`/`on-approval`/`graduated`/`auto`, daily cap, dry run, prominent kill switch)
- `Schedule & Automation` (cron, timezone, notifications)
- `Appearance & Keys` (theme picker, `.env` LLM key form — write-only, never echoed)

---

## 6. Declarative Plugins & Assistants Dock

A single declarative registry (`src/lib/plugins/registry.ts` in `PANT-2597`) powers the **Assistants Dock**, adapting cleanly to every viewport:

- **Responsive Geometry:**
  - `≥ 1280px` (Desktop): **Push Panel** (`360px` wide) docked right.
  - `720px–1279px` (T3 Split): **Overlay Drawer** (`360px` wide, backdrop dismiss, `Esc` to close) so main content keeps its full `720px` width.
  - `< 720px` (Mobile): **Bottom Sheet** (`75vh` max height, swipe/button dismiss).
- **Registered Plugin Slots:**
  1. **Cardea (`PANT-2598`):** Pre-call dossiers, 1-click openers/cheatsheets, and front-desk vetting status. All external/caller-supplied content is rendered inside an explicit `untrusted` visual/data boundary; strictly read-only from GigRadar's side (preserves Cardea's operator-listener boundary).
  2. **Recording Sync:** Live health & recent-capture tiles for **Circleback**, **Fathom**, and **Loom**.
  3. **Mnemosyne & Rolodex:** Shared episodic memory snippets and contact graph links for the currently viewed gig or engagement.
  4. **Votum / Consus (`PANT-2600`):** Pending human-approval queue for outgoing emails, contracts (`send_contract_for_signature`), live invoices, and high-stakes actions. Fails closed if unavailable.
  5. **Janus Shell Status:** Shows embed/standalone state and deep-link to open in T3 Code.

---

## 7. T3 Code Plugin & Janus Shell Embed Contracts

### 7.1 TRUE T3 Code Plugin Surface (`t3/gigradar-plugin.json` + `src/mcp/apps/`)

- **MCP Apps Expansion:** Extend `APP_URIS` in `src/mcp/apps/register.ts` alongside existing `shortlist`, `gig-detail`, `draft-review`, and `weekly-review`:
  - `now-today` (`ui://gigradar/now-today.html`, tool `open_today`): Renders the Now strip + Needs-You queue + upcoming calls + retainer alerts inline in a T3 thread.
  - `engagements` (`ui://gigradar/engagements.html`, tool `open_engagements`): Renders active engagement cards, retainer hour-cap bars, contract bracket status, and invoice drift ledger inline in a T3 thread.
- **Tool Registration:** Add `open_today`, `open_engagements`, and the `PANT-2595` engagement/contract/invoice tools to `t3/gigradar-plugin.json` so `npm run t3:install` exposes the full surface to every T3 agent (Claude, Codex, OpenCode, ACP).
- **Shadow-Focus Invariant:** All interactive browser apply runs stay inside T3's thread-owned preview browser (`open: false` by default). No external Playwright/OS browser window may steal focus during T3 sessions.

### 7.2 Janus Shell Chrome-Free Embed Contract (`PANT-2599`)

- **Activation:** Query param `?embed=janus` or request header `X-Pantheon-Embed: janus`.
- **Chrome Removal:** Hides top-level GigRadar navigation bar and outer page padding; retains the compact **Now Strip** (optional `?chrome=minimal`) and surface content so Janus Shell does not double-wrap navigation.
- **Security Headers:** Sets `Content-Security-Policy: frame-ancestors 'self' http://shell.pantheon.localhost:8740 t3code://app` when embedded.
- **Disabled-Profile Guard:** Exposes `pantheon-web-plugin.json` and respects `/api/plugin-status/gigradar` (`PANT-1216`) so disabled profiles render a clean unavailable state instead of leaking data or 500ing.

---

## 8. Implementation & Verification Checklist for `PANT-2597`

1. **Phase 0:** Fix `brand-*` vs. `theme-*` contrast tokens across all 5 themes; verify 0 axe-core contrast failures in light & dark.
2. **Phase 1:** Ship 720px-first App Shell, Persistent Now/Today Command Strip, and Responsive Assistants Dock (push / overlay / bottom sheet).
3. **Phase 2:** Ship the 5 consolidated surfaces (`/`, `/pipeline`, `/engagements`, `/profile`, `/settings`) with legacy route redirects, pagination/search, and Grants vs. Track-Only Loans opt-in gate.
4. **Phase 3:** Wire `/engagements` to `PANT-2594`/`PANT-2595` APIs/MCP tools, add `open_today` & `open_engagements` MCP Apps, update `t3/gigradar-plugin.json`, and add `?embed=janus` chrome-free mode.
5. **Phase 4 (Ariadne Re-Audit Gate):** Re-run Ariadne against live `http://gigradar.localhost` at `1440×900`, `720×900`, and `390×844` and verify:
   - Average complexity score `≤ 23` (down from `28.7`),
   - Heavy screens `≤ 1` (down from `7`),
   - `0` dead ends,
   - `0` WCAG AA contrast failures (light & dark),
   - `npm test` and `npm run typecheck` pass.
