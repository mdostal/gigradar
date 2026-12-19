# CLAUDE.md

## RULE 0 — the visible side-tab browser, never a headless one

This sits above every other instruction for an agent driving GigRadar.

- **Every page an agent works in opens in the owner's visible, signed-in
  browser tab** (in T3 Code: the preview side tabs, via `preview_status` →
  reuse the existing tab for that site → `preview_open`/`preview_navigate`).
  Boards, trackers, Gmail, forms, assessments and scheduling pages all go there.
- **Never use a headless browser** (Playwright, `run_scan`'s fetcher,
  curl/WebFetch) to judge, sign in to, or work a signed-in or gated site.
  A headless "verification challenge", "needs sign-in", 403, 429 or
  timeout says nothing about the site. Open it in the side tab and read it.
- **Verification checks, CAPTCHAs, 2FA and sign-ins:** open that page in a
  visible side tab right away and leave it open, so the owner can clear it
  next to you. Then continue in that same tab. Do not report it as a blocker
  without the tab already open in front of them.
- The owner and the agent can both drive the same side tab. Use it.
- Never open browser windows on the owner's desktop.


gigradar is an open-source tool suite that finds and helps you interact with
fractional/contract engagements: you configure your profile, needs, and
sources; it scans, gates, tiers, and tracks matching gigs, drafts your
applications, and submits them under the submit policy you set (from
"never" to fully automatic).

**Read `docs/ARCHITECTURE.md` in full before touching anything under
`src/lib/` or `src/app/`.** It is the design contract for this codebase —
this file is just a pointer to it, not a summary of it.

## The core/user-layer boundary

This repo (`src/lib/*`, `src/app/*`) is generic OSS core: it must know
nothing about any specific user — no personal data, no private adapters, no
hardcoded criteria. Anything specific to one person (their `Config`,
credentials/session files, private `Source`/apply adapters) lives in *their
own* storage outside this repo, and only ever plugs into the core through
config or a registered plugin. The test for whether you've broken this
boundary: if adding a site, changing rate rules, or wiring a private scraper
requires editing core code, the boundary is wrong — fix that before adding
the feature. See `docs/ARCHITECTURE.md` for the full contract (`Source`,
`Profile`, `Needs`, `Gig`, etc.).

## Secret handling

**Never log, return, or serialize a resolved secret value — anywhere.**
`config.json` only ever stores `"env:VAR_NAME"` references, never raw
values; only `loadConfig()` resolves those references to real values (for
the pipeline runner), and its resolved output must never be echoed back,
written to disk, or included in an error message. Every other read path
(`readRawConfig()`, the config UI, the MCP server's tools other than
`run_scan`) works with the raw, unresolved document. If you're adding code
that touches `Config`, check which of the two reads it needs — resolving is
the exception, not the default. See `docs/ARCHITECTURE.md`'s "Secrets"
section for the full mechanism.

## Submit policy

**Whether and when gigradar submits an application is the owner's setting,
not a rule of the core.** `Config.submitPolicy` picks a default mode
(`manual`, `on-approval`, `graduated`, `auto`) with per source/tier/group
overrides, a daily cap and a dry run; `autoFire.killSwitch` stops every
mode. Do not add code, tests or docs that forbid a mode or make a mode
unreachable from a surface (dashboard, MCP, T3). What must hold instead:
every submission gigradar itself sends goes through `evaluateAutoFire()`
(`src/lib/apply/autofire.ts`) and `attemptSubmit()`
(`src/lib/apply/submit-runner.ts`), so the policy, kill switch, cap, dry
run and the `autofire_decisions` audit log apply to all of them. An agent
that applies by its own means (a browser) asks the same engine through
`check_submit`; that check is advisory (it reserves nothing) and recording
a submission afterwards is never refused. See
`docs/ARCHITECTURE.md`'s "Submit policy" section.

## Verification

Before considering any change done:

```
npm test
npm run typecheck
```

Both must pass. `npm test` runs the vitest suite (no live network calls);
`npm run typecheck` runs `tsc --noEmit`.

If you change the apply engine or answer recall, also run `npm run eval:apply`
(the apply-quality evals, also run in CI). It must exit 0. See
`docs/ARCHITECTURE.md`'s "Apply-quality evals" section.

## Runtime modes: browser, Electron, or a packaged Tauri app

`npm run dev` / `npm run build && npm run start` — the default, unchanged
browser mode. `npm run electron` — same app in a native desktop window
(spawns `npm run start` as a child process; server code never runs inside
Electron's own process). See `docs/ARCHITECTURE.md`'s "Two runtime modes"
section for the full mechanism.

A third mode, a true double-clickable `.app`/`.dmg` (`src-tauri/`, `npx
tauri dev` / `npx tauri build`), packages the same server into a bundled
Node sidecar with real signed auto-update (dev/prod channel toggle via a
native tray menu) — see `docs/ARCHITECTURE.md`'s roadmap entry for the
`tauri-installer` epic and `.github/workflows/tauri-release.yml` for the
release pipeline.

## Using gigradar as an MCP tool

gigradar ships an MCP server (`src/mcp/server.ts`, tools in `src/mcp/tools/`,
run via `npm run mcp`) with tools over stdio for the dashboard loop: sweep, list and filter, explain a rejection, edit criteria
and schedule, stage/edit/approve drafts, the submit policy, issues, answer
memory, people and company memory, the career tree, and the career knowledge graph (with its deep-dive questions and the live multi-turn career interview). Three of them (`open_shortlist`,
`open_gig`, `open_draft`) open MCP Apps from `src/mcp/apps/` (view code in
`src/mcp/apps/ui/`, served inline; gig text only via `textContent`). Every tool carries an
accurate `readOnlyHint` (pinned by `src/mcp/__tests__/annotations.test.ts`).
Nothing under `src/mcp/` may import `src/app`. See
[`docs/mcp-setup.md`](docs/mcp-setup.md) for the tool table and client
config for T3 Code, Claude Code and Claude Desktop.
