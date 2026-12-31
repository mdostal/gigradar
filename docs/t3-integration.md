# GigRadar and T3 Code: what each one owns

Decision doc for PANT-1555, story 2 of the PANT-1560 epic. Written 2026-11-28.

The founder asked for the back-and-forth with the user to move into
[T3 Code](https://github.com/pingdotgg/t3code). This doc maps every
GigRadar page and flow to one of two answers: "T3 already does it" or
"GigRadar must build it". It then says what we drop, what becomes an MCP
tool or MCP App, and what stays as a small local fallback page. Stories 3
to 6 (PANT-1556 to PANT-1559) build to this doc.

Sources read:

- GigRadar `dev` at `4ddf68a`: `src/app/**`, `src/mcp/server.ts`,
  `src/lib/chat/agent-chat-loop.ts`, `docs/ARCHITECTURE.md`,
  `docs/mcp-setup.md`.
- T3 Code `main` at `fd421e7` (2026-11-28), `docs/user/`: `html-renders`,
  `question-attachments`, `permission-modes`, `remote-access`,
  `mobile-notifications`, `outside-agents`, `prompt-links`,
  `project-settings`, `t3-json`, `secrets`, `workflows`, `browser`,
  `providers-claude`, `composer`.

## Decision in one paragraph

GigRadar keeps its core: sources, the explainable gate, tiering and
ranking, drafts, prep packets, the scheduler, issues, the store, and the
Pantheon adapter. Its **MCP server becomes the main user surface**. An
agent in a T3 thread drives the whole loop through MCP tools, and three
**MCP Apps** (shortlist, gig detail, draft review) render inside the
thread on desktop, web and phone. T3 already provides the chat, approvals,
questions with file attachments, phone access, push notifications, charts
and the in-app browser, so we drop our own versions of those: `/chat`,
the contextual chat trigger, `/profile-assist`, `/metrics`, the dashboard
pages, the theme system and the setup wizard. A **minimal local fallback
page** stays for the things that have to happen on the host machine with a
human present: capturing logins in a real Chrome, Gmail OAuth, clearing a
verification challenge, auto-fire and the kill switch, and an offline,
read-only view of gigs and approved drafts. The one T3 Code change we carry is a
small, general page slot that shows a local app such as GigRadar from the sidebar. If T3
needs a change, it goes upstream as a PR.

## What T3 Code gives us (from its own docs)

| T3 capability | Doc | What it replaces in GigRadar |
| --- | --- | --- |
| Agent threads with any provider (Claude Code, Codex, ...), skills from `.claude/skills` | `providers-claude.md` | `/chat` and `src/lib/chat/agent-chat-loop.ts` (our own Anthropic tool loop) |
| **MCP Apps** ([ext-apps](https://github.com/modelcontextprotocol/ext-apps)) render below their tool call, on web, desktop and mobile, in light and dark. T3 asks before an app runs a **non-read-only** tool. Requires Codex or Claude Code 2.1.301+. Interacting requires the thread's agent session to be running. | `html-renders.md` | The interactive tables and forms of `/`, `/gigs`, `/today`, `/drafts` |
| **Visual replies** (sandboxed HTML charts and tables, theme-aware) | `html-renders.md` | `/metrics` charts, the dashboard's metrics teaser |
| **Permission modes** (Supervised, Auto-accept edits, Auto, Full access) and in-thread approvals, subagent approvals included | `permission-modes.md` | Our chat loop's "propose, then approve" step (`resolveChatApprovalAction`) |
| **Questions with file attachments**: the agent gets the saved file path | `question-attachments.md` | `/setup` wizard steps, resume upload in `/config` |
| **Remote access** (T3 Connect, LAN, Tailscale, SSH): drive the host from phone or browser | `remote-access.md` | Our need for a phone-friendly UI. The app's `127.0.0.1` binding stays. |
| **Mobile notifications** when an agent finishes, fails or needs approval or input | `mobile-notifications.md` | Nothing today. Desktop `notify-send`/`osascript` (`src/lib/notify/desktop.ts`) stays for the scheduler. |
| **Built-in browser** shared by user and agent, with profiles and cookie import | `browser.md` | `/profile-assist` (our LLM-plus-Playwright loop) |
| **Prompt links** that open a prefilled draft and never auto-send | `prompt-links.md` | The contextual "ask about this" chat trigger |
| **Scheduled tasks** and webhooks, which start agent threads | `project-settings.md` | Nothing replaced. Optional daily summary thread (see Scheduler below). |
| **`t3.json`** project actions (setup, dev, test scripts), plus project settings | `t3-json.md` | Run instructions in README. Story 6 ships one. |
| **`request_secret`** private card | `secrets.md` | Not adopted for GigRadar secrets (see Secrets below) |

## Page-by-page and flow-by-flow map

Legend for **Decision**:

- **Drop**: removed in story 6 once its replacement reaches parity.
- **Tool**: becomes MCP tools (story 3).
- **App**: becomes part of an MCP App (story 4).
- **Thread**: done through T3's question flow and a skill (story 5).
- **Fallback**: stays on the minimal local page.
- **Core**: no UI change. Stays as it is.

| GigRadar page or flow | What it does today | T3 covers? | Decision |
| --- | --- | --- | --- |
| `/` Dashboard (`dashboard-overview-client.tsx`), `/[group]` | Glance tiles, today's top 5, metrics teaser, links deeper | Partly. A thread can show a summary, but there's no glance page. | **Drop** the page. Glance tiles become the **header of the Shortlist App**. `get_status_summary` stays as a tool. Group pages become a `groupId` argument. |
| Sonar sweep header, "Sweep now" | Last scan time, `sweepNowAction` | Approvals, yes. The sweep itself, no. | **Tool** `run_scan` (exists; mark it a write tool). The Shortlist App shows last-scan time and a Sweep button that calls `run_scan` through T3's consent prompt. |
| `/gigs`, `/[group]/gigs` All Gigs table | Per-column filters, status `<select>`, bulk "applied elsewhere" | No | **App: Shortlist** (filters, status change, bulk action). **Tools** `list_gigs` (exists, add filters), `update_gig_status` (exists), `bulk_update_gig_status`. |
| Sync-status dropdown (`sync-status-registry.ts`) | Pulls real application status back from every registered status tracker (`src/lib/trackers/`) | No | **Tool** `reconcile_statuses(sourceId)`, driven by the same tracker registry. A menu item in the Shortlist App. For a board gigradar cannot fetch itself, the agent opens the board's applications page in its own signed-in browser, evaluates the tracker's `extractorScript` (from `list_trackers`) there and passes the rows to `import_tracker_rows`. |
| `/today` daily shortlist | Daily view: rank buckets, hide out-of-band rates, confirm a rank bucket | No | **App: Shortlist** with a `today` preset (same data, as today). **Tool** `confirm_rank_bucket`. |
| Gig detail slide-over (`gig-detail-panel.tsx`, `gate-reasons.ts`) | Full JD, per-rule gate reasons, prev/next, draft and prep sections | No | **App: Gig detail** (JD, gate reasons rule by rule, status, draft and prep buttons). **Tools** `get_gig` (exists, add gate reasons), `explain_gate(key)` (why a gig passed or was rejected, verbatim reasons). |
| `/gigs/[key]/interview` interview workspace | Prep packet for a gig | No | **Tool** `generate_prep_packet`, `get_prep_packet`. Shown as a **tab in the Gig detail App**. |
| "Generate draft" (`generateDraftAction`) | LLM draft from profile, gig and resume | No | **Tool** `generate_draft(key, resumeId?)`. |
| `/drafts` review and approve | Edit while `draft`, approve or reject, copy-ready text, link to the real gig, "Mark submitted" | Approvals, yes. Draft editing, no. | **App: Draft review**. **Tools** `list_drafts`, `get_draft`, `update_draft_content` (refuses unless status is `draft`, as today), `set_draft_status(approved \| rejected)`, `mark_draft_submitted`. **Approving submits only under the `on-approval` submit mode.** `mark_draft_submitted` only records that the human sent it themselves. It sends nothing, and the agent calls it only when the user says they submitted. |
| `/metrics` | Weekly throughput charts | **Yes**, as visual replies | **Drop** the page. **Tool** `get_metrics(range)` returns the numbers from `metrics-calc.ts`, and the agent draws them with T3's HTML renders when asked. No MCP App. |
| `/chat` and `agent-chat-loop.ts` | Our own agent: ~19 tools, propose-then-approve, memory | **Yes**: threads, approvals, permission modes, phone | **Drop** the page and the loop. Its tool set moves to the MCP server (story 3). `note_preference`/memory becomes the skill's job (story 6) or a `note_preference` tool if story 5 finds it needed. |
| Contextual chat trigger (`contextual-chat/`) | "Ask about this" from a page | **Yes**: prompt links | **Drop**. The fallback page links "Open in T3" with a prompt link (`https://app.t3.codes/new?prompt=...&repo=mdostal/gigradar`). The link only opens a draft. It never sends anything. |
| `/profile-assist` | LLM drives Playwright to fill profile fields, with guided and full-auto modes | **Yes**: T3's built-in browser shared with the agent, plus approvals | **Drop** in story 6 after a parity check. The agent reads a profile page in T3's browser and writes through `propose_config_edit`. |
| `/setup` wizard | Guided first-run and "change preferences" | **Yes**: questions with attachments | **Thread** (story 5). Tools `get_config` (raw, never resolved), `propose_config_edit` / `save_config_section`, `list_role_templates`, `list_source_presets`. **Drop** the wizard in story 6. |
| `/config` Profile, Groups, Needs, role areas, tier scoring | Full form editor | **Yes**, through the thread | **Thread** plus the tools above. Story 6 drops the forms. |
| Resume ingestion (`extractProfileFromResumeAction`, `resume-store.ts`) | Upload a resume, extract the profile | **Yes**: attachments give the agent a file path | **Tool** `ingest_resume(path)`, `list_resumes`, `remove_resume`. The path comes from T3's attachment. |
| `/config` Sources: enable or disable, settings, add from preset, custom LLM source test | Pairs editor, test extraction | Partly | **Tools** `list_sources` (raw settings, `env:` refs shown as literal strings), `set_source_enabled`, `add_source`, `test_custom_source` (network, so not read-only). |
| `/config` Sources: **Capture login**, embedded capture, Google capture | Opens a real, non-fingerprinted Chrome on the host for the human to log in | **No**. T3's browser is a different profile and isn't the anti-bot-safe Chrome that `real-chrome.ts` exists for. | **Fallback** ("Connections" section). Tools report state only: `get_source_health` (needs login, session age, last error). |
| `/config` Sources: **Gmail OAuth** | OAuth redirect to a `127.0.0.1` callback | No | **Fallback** (Connections). |
| `/config` Schedule | Cron string plus timezone | **Yes**, through the thread | **Thread** via `save_config_section("schedule")`. |
| `/config` Automation: apply-profile, auto-draft, notify on green | Toggles | **Yes**, through the thread | **Thread**, except auto-fire (next row). |
| `/config` Automation: **submit policy, auto-fire rules and kill switch** | Decides when an application is really sent | Yes, through the thread | **Tools** `get_submit_policy`, `set_submit_policy`, `engage_kill_switch`, `submit_application`, `check_submit`. *(Original decision, superseded:)* No MCP tool may arm auto-fire or edit its rules. The one write allowed over MCP is `engage_kill_switch` (turns auto-fire **off**), because it only ever makes things safer. Reading the current state is fine (`get_status_summary`). |
| `/config` Appearance (themes, app icon) | Theme picker for our UI | MCP Apps follow T3's light and dark | **Drop** with the pages. The fallback page uses one plain theme. |
| LLM API key (`setLlmApiKeyAction`) | Writes a key | See Secrets | **Fallback** (or `.env` / Portunus directly). Never through an MCP tool argument. |
| `/issues` | Severity-tiered issues, resolve, retry a source, verification co-pilot | Partly: phone alerts, the thread | **Tools** `list_issues`, `resolve_issue`, `retry_source`. The **verification co-pilot** opens a real Chrome on the host, so it stays on the **Fallback** page. Tools return a fallback-page link for it. |
| Market Forensics (repost chains, ghosting cohorts, harvester list, scam ledger) | Analytics-only report over the store | **Yes**, as visual replies | **Tools** only: `get_market_forensics`, `sync_repost_chains`, `list_scam_incidents`, `record_scam_incident`. No page, no `/api` route and no nav item: the report is read and exported through the tools, and the agent draws charts when asked. |
| Scheduler (`npm run scheduler`), backoff, auto-draft on scan, desktop notify | Deterministic sweeps on cron | No (T3 scheduled tasks start an LLM thread, which costs tokens and isn't deterministic) | **Core**, unchanged. Optional: a T3 scheduled task once a day that calls `list_gigs` for new greens and `list_issues`, so the summary lands on the phone through T3's notifications. Document it in story 6. Don't replace the scheduler. |
| Pantheon adapter (`/api/pantheon/*`) | Pantheon triggers runs and stages drafts | Not related | **Core**, unchanged. |
| Electron wrapper, Tauri `.app` with auto-update | Native desktop shell for our UI | **Mostly yes**: T3 desktop, web and mobile, plus remote access | **Founder decision needed** (see open questions). Recommendation: freeze now, drop in story 6 once the app works from T3 alone. The fallback page runs with `npm run start`. |

## MCP tools (story 3, PANT-1556)

Shipped in PANT-1556; `docs/mcp-setup.md` has the final tool table. Story 5
(PANT-1558) shipped the rest: `propose_config_edit` (a dry run of
`save_config_section` that returns the changes), `add_source`,
`set_source_enabled`, `ingest_resume` and `remove_resume`, plus the
`gigradar-setup` skill (`.claude/skills/gigradar-setup/SKILL.md`) that runs
setup in a thread.
`resolve_issue` and `engage_kill_switch` shipped as write, idempotent.

Every tool carries MCP `annotations`. T3 asks before an MCP App runs any
tool that isn't read-only, so `readOnlyHint` has to be accurate. A read
tool marked as a write tool causes needless prompts. A write tool marked
read-only skips the user's consent, and that is a bug.

| Tool | Status | Annotations |
| --- | --- | --- |
| `list_gigs` (filters: tier, status, search, groupId, band, rank bucket, seen window, `view: "today"`) | exists, extend | read-only |
| `get_gig` (now includes gate reasons) | exists, extend | read-only |
| `explain_gate` | new | read-only |
| `get_status_summary` | exists | read-only |
| `get_metrics` | new | read-only |
| `list_drafts`, `get_draft`, `get_prep_packet` | new | read-only |
| `list_issues`, `list_sources`, `get_source_health`, `get_config` (raw) | new | read-only |
| `list_role_templates`, `list_source_presets`, `list_resumes` | new | read-only |
| `update_gig_status`, `bulk_update_gig_status`, `confirm_rank_bucket` | exists / new | write, idempotent |
| `run_scan`, `reconcile_statuses`, `retry_source`, `test_custom_source` | exists / new | write, open-world (network) |
| `generate_draft`, `generate_prep_packet` | new | write (LLM call, stores a row) |
| `update_draft_content`, `set_draft_status` | new | write |
| `mark_draft_submitted` | new | write. Description: "records that the user submitted this themselves; sends nothing" |
| `resolve_issue` | new | write |
| `propose_config_edit` | shipped (story 5) | read-only (dry run) |
| `save_config_section`, `add_source` | shipped | write |
| `set_source_enabled` | shipped (story 5) | write, idempotent |
| `ingest_resume`, `remove_resume` | shipped (story 5) | write (`remove_resume` idempotent, destructive) |
| `engage_kill_switch` | new | write. It can only turn auto-fire **off**. |

Rules that bind every tool:

- **Never return a resolved secret.** Only `run_scan` (and anything else
  that calls the pipeline) uses `loadConfig()`. Every other tool reads
  `readRawConfig()`, where `env:` refs come back as literal strings.
- **Submitting follows the owner's submit policy** (`Config.submitPolicy`,
  superseding this doc's original "no submit path" rule, which went against
  the founder's direction). `get_submit_policy` / `set_submit_policy` read
  and set it; `submit_application`, `check_submit` and `set_draft_status`
  act under it. Every submission goes through `evaluateAutoFire()`.
- **Tools are thin clients of `src/lib`**, the same as the Pantheon
  adapter and today's server actions. No gating, tiering or reason
  rewriting in the MCP layer.
- Transport stays stdio (`npm run mcp`). T3 runs Claude Code or Codex, and
  they pick the server up from the repo's `.mcp.json`. After a change, run
  **Restart agent session** in T3 (`composer.md`). `docs/mcp-setup.md`
  gains a "T3 Code" section.

## MCP Apps (story 4, PANT-1557)

**Status: built** (`src/mcp/apps/`, tools `open_shortlist`, `open_gig`,
`open_draft`; user-facing notes in `docs/mcp-setup.md`'s "MCP Apps"). The
three apps share one inlined HTML document; Shortlist can navigate to Gig
detail and on to Draft review in place, so the whole loop stays in one
rendered app. Not verified yet: a recorded run inside T3 Code itself.

Three apps, built to the ext-apps standard and served as `ui://` resources
from the same MCP server. Each app calls the story 3 tools, so T3's
consent prompt covers every write.

1. **Shortlist**: glance header (counts by tier, last scan, open issues,
   Sweep button), a filterable table, `today` preset, per-row status,
   bulk "applied elsewhere", confirm a rank bucket. Opening a row opens
   Gig detail. This replaces `/`, `/gigs`, `/[group]/*` and `/today`.
2. **Gig detail**: JD, the gate's per-rule reasons (passed and rejected),
   tier and band, status, Generate draft, and a prep packet tab. This
   replaces the slide-over and `/gigs/[key]/interview`.
3. **Draft review**: edit cover text and answers while `draft`,
   Approve or Reject, copy-ready text, "Open job page" (a T3 side tab), and
   "I submitted it" (`mark_draft_submitted`). This replaces `/drafts`.

No app for metrics (visual replies cover it), setup (questions cover it)
or issues (a list in the thread is enough; a fourth app can come later).

Every registered app now renders in a thread (PANT-3094): Shortlist, Gig
detail, Draft review, Weekly account review, **Today** (`open_today`:
Needs-you issues, retainer and invoice alerts, plugin health) and
**Engagements** (`open_engagements`: retainer burn, drift findings,
contracts, invoices, obligations) and **Boards** (`open_board_health`:
stuck applications as full cards, closed today, one light per board; its
fixes are Open in T3 tab and Retry source). Today, Engagements and the
Boards tool itself are read-only.
`src/mcp/__tests__/app-screens.test.ts` renders each one from a fixture
under happy-dom and fails on a throw or the banner error.

Limits to design around, from `html-renders.md`: apps stay viewable after
a turn but only respond while the agent session runs. They need Codex or
Claude Code 2.1.301+. Navigating away from the app's own page stops it.

**Links open in a T3 side tab, never the system browser (RULE 0,
PANT-3095).** In T3 desktop `app.openLink` reaches `shell.openExternal`
and opens the owner's desktop browser, outside the signed-in T3 side tab
where boards are worked. So no app calls `app.openLink`, `window.open` or
navigates its frame. Every link button ("Open job page" in Gig detail and
Draft review, the Weekly review links, and supported actions on
stuck applications) calls `openInT3Tab()`
(`src/mcp/apps/ui/components/openInT3Tab.js`). It sends the agent a chat
message (`app.sendMessage`) built from a fixed template and ids only: the
gig key, the episode id, the blocked-reason enum and the platform id, or a
weekly review's week and item ref (`{accountId}:{surface}:{index}`). It
never carries a URL, a title, a company or page text; the agent reads
those through tools and opens the page in a T3 side tab. Each id must match
its pattern, or nothing is sent. There is no Copy link. With no agent
session the app shows "The agent session isn't running. Start it, then
press again."; a declined consent shows "Not sent." T3 asks for consent
once per click.

### Apply in core's order from a thread

The `gigradar-apply` skill takes its order only from `list_apply_batch`, by
priority level and then by core's private rank key, asks `check_submit`, and
reserves a slot with `reserve_apply_slots` before it opens a posting. A gig that an
earlier run started without an outcome waits until someone looked for proof of a send. A platform limit stated on a
page is recorded with `record_platform_limit` or `report_browser_apply` and
lowers that platform's budget. The skill stops when the build that answers is too
old or stale, and `cutover` in `get_level_readiness` says whether the day's
work came from core. See "Which build answers" and "A day from core" in
[ARCHITECTURE.md](ARCHITECTURE.md).

### Work together on a stuck application

From Today choose **All N on Boards**, or use `open_board_health` to see
the full stuck cards and board lights. If only **Open gig** is available,
inspect the gig and ask the agent to resume in the visible T3 side tab.
Reuse the tab without reloading. Stop if another lane holds the gig.
Pre-fill verified fields, bring the tab forward and ask the owner to
clear the blocker. After handoff check for an existing send, then run
`check_submit` before submitting under the owner's policy. Respect pacing
and record the confirmed send with `record_application` before closing.
Use `open_daily_report` for the day's totals by level and platform.

## Back-and-forth setup in the thread (story 5, PANT-1558)

- The agent asks profile, needs, groups and source questions with T3's
  question flow. The user attaches a resume or a LinkedIn PDF, and the
  agent receives a path. It calls `ingest_resume(path)` and proposes
  config edits. Each edit goes through `saveConfig()` (shallow merge,
  zod-validated) as today.
- `config.json` keeps only `env:VAR_NAME` references. A tool that writes
  config must reject a raw value in a field meant to hold a secret and ask
  for an `env:` reference instead. No such guard exists in `saveConfig()`
  today (checked `src/lib/config/`), so story 5 adds it with tests.

## Applying in T3's browser (PANT-2014)

The apply engine can fill a queued application in the T3 thread's own
preview browser instead of a Playwright browser of its own.
`createT3PreviewActuator()` (`src/lib/apply/engine/t3-preview-actuator.ts`)
is a `FormActuator` over T3's `preview_*` tools:

| Engine step | T3 call |
| --- | --- |
| `open(url)` | `preview_open` with `open: false` (a background tab: shadow focus), then `preview_navigate` with `readiness: "load"` |
| `html()` | `preview_evaluate` serialises the live form state (typed, ticked, selected; never a password or file input), leaves out scripts, styles, stylesheet links and SVG drawing (no driver reads them; a live Greenhouse page goes from 103 KB to 53 KB), and reads it back in 16 KB chunks, under T3's 64 KB result cap. The page hashes each chunk and the whole copy; a chunk the agent hands back cut short or changed fails the read instead of reaching the driver |
| `url()` | `preview_status` |
| type, select, click, upload | `preview_act` (real gestures; an upload needs an absolute path) |
| click an option by its text | `preview_evaluate` marks the option, then `preview_act` clicks it |
| handoff (CAPTCHA, sign-in, emailed code) | `preview_open` with `open: true` on the same tab |
| final review: the submit policy held a filled form back (status `filled`) | `preview_open` with `open: true`, so the owner sees the form as filled |
| `close()` | nothing: T3 gives agents no tool to close a tab, so it stays in the thread's browser |

T3's `preview_*` tools can only be called by the agent in the thread, not
by gigradar's process, so the run is relayed (`src/lib/apply/t3-relay.ts`):

1. The agent calls `t3_apply_start` with the queue's `platform` (and an
   optional `tabId` or `profileId`). gigradar starts
   `runNextApplication()`, the same run as `npm run apply:drain`, and
   returns its first `preview_*` call.
2. The agent makes that exact call in T3 and passes the result (or the
   error) to `t3_apply_step` with the `sessionId` and `callId`. That
   returns the next call, and so on.
3. When the run ends, `t3_apply_step` returns its outcome: status,
   reasons, unanswered question labels, whether a submit was attempted,
   the `tabId` and whether the tab was shown. Never an answer's value.
   A tab that was not shown (a failed run, a missing answer) stays in the
   background; passing its `tabId` to the next `t3_apply_start` reuses it
   instead of opening another.

The submit policy decides every send, as everywhere else: the run goes
through `evaluateAutoFire()` and `attemptSubmit()`, so the kill switch,
daily cap, dry run and audit log apply. A run nobody steps for 10 minutes
is stopped and recorded as a failed attempt. At most 4 runs at once.

### A signed-out board (#670)

A browser run that finds a board signed out reports `blocked` with reason
`sign-in`. The first such report on a platform returns `ownerAction` and
`signedOut: { since, alreadyReported: false }`: ask the owner once. Until
the board is signed in again, every later sign-in report on that platform
returns `alreadyReported: true` and no `ownerAction`, `get_apply_overview`
shows the platform's `signedOutSince`, and `list_apply_batch` skips its
gigs with the reason `signed out`, so later paced slots move on to other
boards instead of asking again. The stretch ends with the next `started`,
`filled` or `needs-answer` report on the platform, or a `signed-in` report
(`report_browser_apply` with `result: { status: "signed-in" }`) once the
agent sees the board signed in. A stretch also lapses 24 hours after the
report that opened it: the platform leaves the skip list and the next
sign-in block asks the owner again.

Which report opened a stretch is decided in arrival order and fixed once
stored, so a retry with the same `reportId` answers the same way and a
block observed earlier but delivered late does not ask again. Repeat
sign-in blocks raise no stuck notification of their own: the owner gets
one per stretch, and every blocked gig is still listed with the stuck
applications. The state is read from the browser reports
(`src/lib/apply/signed-out.ts`); nothing else is stored.

### Filling a stored password into the T3 tab: what is still missing

The goal: an agent fills a password stored in Portunus into the visible T3
tab, on sites with a strict content security policy too, without the value
reaching the agent, the page's scripts, a log or the clipboard.

What exists (Portunus, not gigradar): `portunus browser fill` (MCP:
`portunus_browser_fill`) types a stored value over the Chrome DevTools
protocol, checks the page's origin against the origins a human allowed with
`portunus browser allow`, and returns only a character count. Typing over
DevTools does not run page script, so a content security policy should not
block it; that is not tested yet.

What is missing, outside this repo:

1. **A way for Portunus to reach the T3 preview tab.** T3's preview browser
   offers no DevTools endpoint (nothing answers on 9222). An open debugging
   port would let any local program drive the signed-in browser, so this
   needs a narrow, authenticated bridge in T3 that exposes only the preview
   tab. That is an upstream T3 change.
2. **Allowed origins per sign-in entry.** A human sets them in Portunus for
   each board.

Rules for the agent once the bridge exists:

- Fill only with `portunus_browser_fill`, never `preview_act` or
  `preview_evaluate` with the value, never the clipboard. `html()` already
  leaves password inputs out of what it reads back.
- An origin mismatch is a refusal: do not retry elsewhere; report the
  sign-in block as above.
- Press Sign in only when the fill reported a character count above zero.
- After signing in, report `signed-in`.

The loopback handoff helper stays refused on strict sites (they block calls
to 127.0.0.1), so until the bridge lands the signed-out report above is the
path: the owner is asked once and signs in by hand.

## GigRadar as a T3 plugin (PANT-2014)

T3 has no plugin package format. What reaches every agent it runs
(Claude, Codex, Grok Build, OpenCode, and ACP agents such as Kiro and
Antigravity) is the `mcpServers` list in `~/.t3/userdata/settings.json`
(T3 docs, "MCP servers"). `t3/gigradar-plugin.json` is GigRadar's
manifest: the server entry, the three MCP Apps (`open_shortlist`,
`open_gig`, `open_draft`), the knowledge graph tools, the T3 browser apply
tools and the project skills. A test checks every listed tool against the
real server.

```
npm run t3:install             # prints the entry and the file; writes nothing
npm run t3:install -- --write  # merges it in (old file kept as settings.json.gigradar-backup)
```

Then run **Restart agent session** in T3. Options: `--settings <path>`
for another T3 home, `--data-home <dir>` to pin another data location.

The entry runs `npm --silent --prefix <checkout> run mcp` (suppressing npm's banner so MCP stdio stays pure JSON-RPC) with two variables (plus `XDG_CONFIG_HOME` when `--config-home` or `XDG_CONFIG_HOME` is set):

- `XDG_DATA_HOME`: an absolute path, by default the parent of today's
  data directory, so every agent, the CLI and the local page read the
  same `config.json`, `.env` and `gigs.db`, whatever directory or home an
  agent starts in.
- `GIGRADAR_DISABLE_NOTIFICATIONS=1`: no OS notifications from the
  server; T3 notifies about the thread itself.

The installer keeps every other setting and server, keeps fields it does
not set on an existing `gigradar` entry (such as `"enabled": false`),
changes nothing on a second run, and refuses a settings file it cannot
parse rather than replacing it. The entry holds paths and a flag only,
never a secret. The repo's `.mcp.json` still works for Claude Code
threads opened on the checkout; the plugin entry is what makes gigradar
available in every T3 project and to every agent.

## Secrets

GigRadar secrets stay where they are: `.env` (and Portunus for
`env:` resolution). We don't adopt T3's `request_secret` for them yet.
For a third-party MCP server, T3 can only pass the value to a shell
command through a temporary file the agent's commands can read for about
24 hours (`secrets.md`), and that conflicts with "never log or return a
secret". The thread tells the user which `env:` name to set, and the
fallback page keeps the existing API key form. If we want an in-thread
secret card later, it's an upstream T3 PR (a `request_secret` that targets
an MCP server's tool directly), not a fork.

## What we drop (story 6, PANT-1559)

**Status: shipped, except the two items waiting on the founder** (open
questions 1 and 2: the Electron/Tauri shells and `/profile-assist` are
still here).

What went, in two slices:

- Slice 1: `/chat`, `contextual-chat/` and `src/lib/chat/`. Rows link to a
  T3 prompt draft (`src/lib/t3/prompt-link.ts`) instead. The chat tables
  in the store stay so existing databases still open.
- Slice 2: the pages `/gigs`, `/[group]`, `/[group]/gigs`,
  `/[group]/today`, `/today`, `/metrics`, `/drafts`, `/issues`, `/setup`
  and every `/config` route, with the code only they used: `dashboard-*`,
  `today/`, `metrics-client`, `gig-detail-panel`, the gate-reason tooltip,
  the weekly review, the application-due list, the board sync panel, the
  sync-status dropdown, the sonar sweep header, the setup wizard, and the
  Profile, Groups, Needs, Role area, Schedule, Appearance, resume-rule,
  match-quality, rank-bucket and accounts forms. `/` is now the fallback
  page described below.

What each removed view is in T3: `list_gigs` and `open_shortlist` (lists),
`get_gig`, `open_gig` and `explain_gate` (detail and gate reasons),
`get_daily_brief` (Today), `list_inbox_mail` (Today's mail outcomes and
inbox leads, added with this slice), `get_metrics` (metrics), `get_weekly_review`,
`list_application_due`, `list_drafts` and `open_draft` (draft review),
`save_config_section`, `save_resume_rules`, `ingest_resume` and
`set_submit_policy` (settings), `list_accounts` and `update_account`,
`merge_gigs` and `undo_gig_merge`, `reconcile_statuses`, `run_scan`.

What stayed, and why:

- `src/lib` functions a tool or the scheduler still calls
  (`metrics-calc.ts` already lived under `src/lib/metrics/`; only the
  app's re-export went).
- `/pipeline`, `/gigs/[key]/interview`, `/apply`, `/applied`, `/content`,
  `/evals` and `/profile`. They were added after this list was written
  and are not on it, except the interview workspace, which `/pipeline`
  links into for round notes and printable sheets. Whether they move to
  T3 is a separate decision.
- `/profile-assist` (open question 2) and the Electron and Tauri shells
  (open question 1).
- The theme system and app icons: the fallback page and the kept pages
  still render with them. The Appearance form is gone; set `theme` in
  `config.json`.
- The apply profile and analytics-minimum forms, inside Automation on the
  fallback page: no MCP tool edits the apply profile.

### Retiring the standalone shells (PANT-2014 part c): deferred

The Playwright apply browser, the Next.js pages kept above, and the
Electron and Tauri shells stay until T3 parity is confirmed in a live T3
run. That has not happened yet. The checklist before they go:

1. `npm run t3:install -- --write` on a real T3 install; a Claude thread
   and a Codex thread (and an ACP agent such as Antigravity) each list
   gigradar's tools.
2. `open_shortlist`, `open_gig` and `open_draft` render in those threads.
3. A `t3_apply_start` run fills a real Greenhouse form in a background
   tab, reveals the tab on a CAPTCHA, and records the outcome; the
   selectors gigradar passes work as T3 `preview_act` selectors.
4. The founder answers open question 1 (Electron and Tauri).

Then `playwright-actuator.ts` stays only for `npm run apply:drain` on a
machine without T3, and the shells and `tauri-release` workflow go in a
PR of their own.

## The minimal local fallback page

One page (`src/app/page.tsx`, at `/`), `npm run start` at
`http://gigradar.localhost` ("The local address" in `ARCHITECTURE.md`),
works offline with no T3:

- **Connections**: Capture login per source, Gmail connect and disconnect,
  Google capture, source health.
- **Needs you**: open issues, with "Open browser to help clear it" for
  verification challenges, plus Retry source.
- **Automation**: graduated rules and the kill switch, plus the apply
  profile form. The submit policy is edited from a thread with
  `set_submit_policy` or in `config.json` today; a form for it is tracked
  as an open issue.
- **Read-only gigs and approved drafts**: a plain list plus the
  copy-ready draft text and "Mark submitted", so applying still works if
  T3 is down.
- **LLM API key** form (writes `.env`, never echoes it).
- Every gig and draft has an "Open in T3" prompt link.

## Rules carried across

- **Submitting is the owner's setting.** `Config.submitPolicy` runs from
  `manual` to `auto`, with a default and per source/tier/group overrides,
  and it can be set from a thread. Tools, apps, skills and T3 scheduled
  tasks submit only through `evaluateAutoFire()`, so the policy, kill
  switch, daily cap, dry run and audit log apply to every one of them.
  (This replaces the earlier "never auto-submit" rule, which was not what
  the founder asked for.)
- **Never log or return a secret**, in tool results, app payloads, errors
  or the skill.
- **Core and user layer stay separate.** The tools and apps live in this
  repo and know nothing about one user. A user's private sources still
  plug in through config.
- **No fork of T3 Code.** If T3 needs a change, it goes upstream as a PR.

## Open questions for the founder

1. **Electron and Tauri.** T3's desktop, web and mobile apps plus remote
   access cover what our native shell does. Drop both in story 6 (and the
   `tauri-release` workflow), or keep Tauri as the packaged host for the
   fallback page? Recommendation: drop.
2. **Profile-assist full-auto mode.** T3's browser plus an agent covers
   guided mode. Is anyone relying on full-auto against a specific site?
   If yes, it moves to a story of its own instead of being dropped.
3. **Daily phone summary.** Do you want the optional T3 scheduled task
   (daily new greens and open issues) shipped as part of story 6?

## Assumptions (not verified yet)

- That `@modelcontextprotocol/sdk` ^1.30 `registerTool` accepts
  `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`) and the ext-apps `_meta` UI resource link. Story 3
  checks this against the installed SDK before building.
- That T3 picks up a project's `.mcp.json` for Claude Code threads the
  same way Claude Code does on its own. Story 3 confirms this on dragon
  with a real T3 thread.
- Verified against live T3 Code tool schemas (2026-12-08): `preview_act`
  accepts CSS `selector`, `preview_open` supports `open: false` for
  background shadow-focus tabs, and `t3_preview_close` closes a
  thread-owned background tab once a batch completes. `t3:install` also
  supports `--config-home` (auto-inherited from `XDG_CONFIG_HOME`) so a
  separate vault-key directory is preserved alongside `XDG_DATA_HOME`.
- That T3's `settings.json` server entries take an `env` map like
  Claude Code's `.mcp.json` (T3's docs say a server's own JSON works as
  written).

## Signed-in platform sessions

| Platform | Where to use the signed-in account |
| --- | --- |
| LinkedIn | T3 pane for signed-in jobs and applications. Keep the existing public LinkedIn scan separate. |
| Braintrust | T3 pane for signed-in work, with the existing public scan for discovery. |
| GoFractional | T3 pane when the replay hits human verification. Complete verification in the browser. |
| A.Team | Try the existing headless adapter with its scoped saved session. Use the pane when the adapter requires sign-in. |
| Wellfound | Use the headless adapter for job discovery and a signed-in browser for application status when saved sessions are unreliable. |
| Google | Use a regular browser for interactive Google sign-in and the Gmail OAuth connection for unattended mail. |

For configured browser-session sources, the local page links to a T3 draft.
Send the draft with agent browser access enabled to open the sign-in page
in the pane. If a Google sign-in popup is invisible in T3, use the
local page’s regular-browser link, complete the sign-in there, then use
T3 desktop’s browser-profile import if you need that session in the pane.
GigRadar’s **Capture login** under Connections on the local page is the path for
saving a scoped session for headless use on a supported host.

For LinkedIn, Wellfound and GoFractional application status, the existing
trackers can read from a running signed-in browser configured with
`settings.cdpUrl`. From a signed-in browser without that connection, call
`list_trackers` for the page URLs and extractor, then pass its output to
`import_tracker_rows`. The local page's session alerts describe saved state
for headless use. `list_trackers` reports each tracker's latest result.

The local scheduler’s keepalive, and a T3 daily task that calls
`run_scan`, refresh Portunus-backed saved sessions for the built-in
GoFractional, A.Team and Wellfound adapters. Refresh requires the
adapter’s authentication check to pass. A successful refresh rewrites
the scoped session with the normal GigRadar vault TTL. An MCP scan
reports any post-scan refresh failures in `sessionRefreshFailures`.

Set `settings.sessionExpiryCookieNames` on a source to the names of its
known auth cookies to show their earliest persistent expiration on the
dashboard up to seven days in advance. Portunus retention deadlines
are shown when present in the vault record. A site can revoke access
independently of either deadline.

### Daily report

The target bar counts each application once. “Stopped by” shows the latest recorded pacing refusal. Platform rows show the binding budget, its source and remaining slots. Expand Evidence to read the quoted notice. Employer holds list each role and its recorded reason. A dash means the value is unknown.

| Question | Read-only tool |
| --- | --- |
| How did the day go? | `open_daily_report` or `get_daily_report` with optional local `day` (YYYY-MM-DD) |
| What is due next? | `open_today` or `get_daily_brief` |

At 00:05 in the profile timezone the scheduler saves the previous day.
A missed close shows as reconstructed. Late records leave the saved totals intact.

### Priority levels in MCP Apps

With priority levels configured, Shortlist and Gig detail show the saved
label or **No level**. Choose a level in either view to filter the shortlist.
Boards shows open work by level and the last seven days of applications.
The daily report uses the same legend for one day. Expand **No level by cause**
to see why applications lack a level. Without configured levels the charts
use one color and board coverage counts open green gigs.
