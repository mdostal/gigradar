REVIEW: ui-designer
VERDICT: flag
SCALE_CALL: in-planning
COMMENTS:

Reviewed: `design-discussion.md`, `grill-record.md`, `src/mcp/apps/` (register.ts, views.ts, html.ts,
ui/app.js, ui/app.css), `src/mcp/__tests__/apps.test.ts`, `docs/t3-integration.md`,
`src/app/app-shell.tsx`, `public/pantheon-web-plugin.json`, `src/lib/metrics/application-dimensions.ts`,
and T3 Code's `McpAppFrame.tsx`, `packages/client-runtime/src/mcpApps/host.ts`,
`packages/shared/src/mcpApp.ts`, `apps/desktop/src/window/DesktopWindow.ts`.
Frame0 CLI is not installed on dragon, so the layouts below are text specs and ASCII mockups.

The draft names the right data (stuck list, per-board health, platform by level, outreach), but
it puts the UI on the wrong surface and has no working "jump to the tab" path. It also misses two
broken views that this epic's "stuck first" view would sit next to. Those three points should be
fixed in the draft before stories are written. The design work itself is small: two new screens
inside the existing MCP Apps document plus edits to three existing screens.

---

## 1. Findings that change the draft

**F1. The UI should be MCP Apps, not a `/boards` Next route.** (Agrees with grill C1 and P1.)
`docs/t3-integration.md` says the MCP server and its MCP Apps are the main T3 surface, and that
`/metrics` and the dashboard pages were dropped. T3 renders apps as
`<iframe sandbox="allow-scripts allow-forms">` over a `ui://` resource
(`McpAppFrame.tsx:480`). A Next route can't render there. `next.config.js` frame-ancestors allow
only the Pantheon shell, and a real T3 plugin won't ship a Next server. Every view in this epic
belongs in `src/mcp/apps/` as a `ui://gigradar/*` resource with a read-only `open_*` tool. A
`/boards?embed=janus` route is optional. Build it only if #471's Janus page needs it, as a thin
React render of the same layout model (see section 6). It is not the primary surface.

**F2. "Jump to that tab" can't use `app.openLink`.** In T3, `openLink` calls `window.open(...,
"_blank")` (`McpAppFrame.tsx:306-311`). The desktop window's open handler sends that to
`electronShell.openExternal` (`DesktopWindow.ts:742-747`). The result is the system browser on the
owner's desktop. That breaks RULE 0 and the "only the T3 browser, never the desktop" rule, and the
system browser isn't the signed-in profile, so a CAPTCHA or sign-in can't be cleared there. The
MCP Apps host has no preview capability. `host.ts` handles only `ui/open-link` and `ui/message`.
The working path today:

- The primary button, **Open in T3 tab**, calls `app.sendMessage(...)` (`ui/message`). T3 shows a
  confirm, then posts into the thread: "Open <url> in the preview side tab for stuck application
  <gigKey> (<reason>) and leave it open." The agent then runs `preview_status`, reuses the site's
  tab and calls `preview_open`/`preview_navigate`. That is one confirm click, and it keeps RULE 0.
- The secondary button, **Copy link**, uses the existing `copyText` with the fallback textarea.
- Gap for the plugin epic: send an upstream T3 PR (MIT, upstream-only per t3-integration.md) that
  adds a host capability such as `ui/open-preview {url}`, or routes `openLink` to the preview side
  tab when the app asks for it. Then the button becomes a direct open and the chat message is only
  the fallback.
- The same problem already exists: "Open job page ↗" in Gig detail and Draft review
  (`app.js` `openExternal`) sends job pages to the desktop browser. File it as a RULE 0 bug and
  move it to the same sendMessage pattern in this epic, since the helper is being written anyway.

**F3. Two of the six registered apps don't render.** `register.ts` registers `now-today`
(`open_today`) and `engagements` (`open_engagements`), but `app.js` has no screen for either one.
`ontoolresult` falls through to `state.screen = "shortlist"`, and `renderShortlist()` then reads
`v.glance.tierCounts` on a payload with no `glance`, which throws a TypeError. `apps.test.ts` only
checks resources and tool wiring, never that each start screen renders. This matters here because
the draft says stuck items "sort to the top of Needs you", and in T3 that is `open_today`, which is
broken. Add to slice A (or a sibling bug story): (a) a Today renderer with stuck items at the top,
(b) a test that every `APP_URIS` key has a start-screen branch and renders its fixture payload
without throwing (jsdom or happy-dom over the inlined document).

**F4. The Ignore buttons in the shortlist app send no reason.** (Agrees with grill H10; this is the
UI side of it.) `app.js` calls `bulk_update_gig_status {keys,status}` and
`update_gig_status {key,status}`. A required reason would make both fail. Spec:
- Picking "ignored" in a row's Status select, or pressing bulk **Ignore**, opens a small inline
  reason strip in place: generic preset chips (Not a fit, Pay too low, Applied elsewhere, Company,
  Duplicate, Other…) plus an optional note field, then **Ignore N**. No modal, because modals in a
  sandboxed iframe fight with autoResize.
- The presets are generic core strings. The owner can extend them through config
  (`ignoreReasons[]`), never in `src/`.

**F5. Level reasons in the UI must not show floors.** (Agrees with grill H17.) The level badge and
its reasons in Gig detail say "P2 · Full-time, band meets the P2 floor". They never say
"<gig rate> ≥ <P2 threshold>". Chart labels, legends and tooltips use the config `label` only.

---

## 2. Views and where they live

| View | Surface | Tool (read-only) | Status |
|---|---|---|---|
| **Boards today**: stuck, per-board lights, platform-by-level chart | `ui://gigradar/boards.html` | `open_boards({range?, groupBy?})` | new screen |
| **Reverse offers**: candidates and outreach status | `ui://gigradar/outreach.html` | `open_outreach({status?})` | new screen |
| **Today**: stuck block at the top (compact form of Boards' stuck list) | existing `now-today` | `open_today` | fix the missing renderer (F3) |
| **Shortlist**: P-level column and filter, ignore reason strip | existing | `open_shortlist({level?})` | edit |
| **Gig detail**: P-level badge and reasons, "Reverse-offer candidate" chip | existing | `open_gig` | edit |

All of these stay in the one inlined document (the existing pattern), with `data-app` choosing the
start screen. Boards → a stuck card → **Open gig** goes on to Gig detail in place, using the
existing `state.history` and Back. Boards ↔ Reverse offers are linked from each other's header.

Each tool's text summary leads with the loudest fact so the agent says it in chat too, for example
"3 applications stuck (2 CAPTCHA, 1 unanswered question). Boards: 6 worked, 2 partial, 1 not
worked." That is the second channel for "loudly". Grill H7 shows the desktop notification is
disabled on the MCP path.

Not doing: a separate stuck-only app (it would split one glance in two), polling or auto-refresh
(an app only responds while the agent session runs, and an "as of" stamp plus **Refresh** is
honest), or a fullscreen-only layout (offer `requestDisplayMode("fullscreen")` as an extra for the
chart, never as the only way to read it).

---

## 3. Layouts at ~720px

Host facts: inline frames start at 320px tall, autoResize up to 2000px (`mcpApp.ts:12-13`), and
width is the thread column. Content width is about 696px after the existing 12px body padding. The
existing breakpoint is 600px, where tables become stacked cards and touch targets grow to 40px.

### 3a. Boards today (`open_boards`)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ GigRadar · Boards today             as of 14:05 CT · slot 3/4   [Refresh]     │
│ [Reverse offers →]                                                            │
├──────────────────────────────────────────────────────────────────────────────┤
│ ▌⚠ 3 applications stuck. Each one needs you.                      (red band) │
│ ┌──────────────────────────────────────────────────────────────────────────┐ │
│ │ [CAPTCHA]  BambooHR ← found on GoFractional             stuck 2h 14m     │ │
│ │ Acme Corp: Fractional CTO                                    P1 · green  │ │
│ │ ➜ Solve the CAPTCHA in the T3 tab, then say "continue Acme".            │ │
│ │ [Open in T3 tab]  [Copy link]  [Open gig]           [Mark resolved]      │ │
│ └──────────────────────────────────────────────────────────────────────────┘ │
│ ┌ [QUESTION] Greenhouse ← found on LinkedIn                  stuck 41m ────┐ │
│ │ Beta Inc: VP Engineering                                     P2 · green  │ │
│ │ ➜ Answer: "Are you willing to relocate to Denver?"                       │ │
│ │ [ answer field ............................................ ] [Save]   │ │
│ └──────────────────────────────────────────────────────────────────────────┘ │
│ + 1 more stuck  [Show]                                                        │
├──────────────────────────────────────────────────────────────────────────────┤
│ Boards   ✕ 1 not worked   ◐ 2 partial   ○ 1 no data   ● 6 worked             │
│ ┌────┬────────────────┬──────────────┬───────────┬────────────┬────────────┐ │
│ │    │ Board          │ Crawl        │ Applied   │ Open fit   │ 7 days     │ │
│ ├────┼────────────────┼──────────────┼───────────┼────────────┼────────────┤ │
│ │ ✕  │ Fractus        │ none today   │ 0 / 5     │ 12         │ ●●●◐✕✕✕    │ │
│ │    │ ➜ Crawl hasn't run since Tue. [Retry source]                       │ │
│ │ ◐  │ LinkedIn       │ headless     │ 18 / 25   │ 40         │ ●●●●●◐◐    │ │
│ │    │   blocked      │              │           │            │            │ │
│ │    │ ➜ Open it in the T3 tab to check it. [Open in T3 tab]              │ │
│ │ ◐  │ FractionalFind │ page 1 of 7  │ 2 / 5     │ 0 (partial)│ ●●●●●●◐    │ │
│ │ ○  │ fractionaljobs │ no runs yet  │ —         │ —          │ ○○○○○○○    │ │
│ │ ●  │ GoFractional   │ ok 11:02     │ 3 / 5     │ fully worked│ ●●●●●●●   │ │
│ │ …  │ ▸ 5 more worked                                                    │ │
│ └────┴────────────────┴──────────────┴───────────┴────────────┴────────────┘ │
├──────────────────────────────────────────────────────────────────────────────┤
│ Applications by platform     [Today | 7d | 30d | All]   [Applied on | Found on]│
│                                                                               │
│ LinkedIn Easy Apply ███████████▓▓▓▓▓▓▒▒▒▒░░░░░▨▨▨▨▨▨▨▨▨▨▨▨             212   │
│ Greenhouse          ████▓▓▓▓▒▒░░▨▨▨▨                                    48   │
│ BambooHR            ██▓▓▒░▨▨                                            21   │
│ Ashby               █▓▒▨▨                                               14   │
│ Other (6 platforms) █▓▒░▨▨▨                                             19   │
│ ─────────────────────────────────────────────────────────────────────────── │
│ Unknown             ▨▨▨▨▨▨▨▨▨▨▨▨▨▨▨▨▨▨▨▨                                88   │
│                                                                               │
│ ■ P1 Fractional leadership  ■ P2 FT exec  ■ P3 Fractional  ■ P4 FT  ▨ No level│
│ 402 applications · one sent on two platforms counts in both rows               │
│ ▸ Found on × Applied on (table)                                               │
└──────────────────────────────────────────────────────────────────────────────┘
```

Order is fixed: stuck, then lights, then chart. It never changes with the data. The 7-day strip
is optional. It needs `source_runs` history, and it is what makes "errors on two days running"
visible.

### 3b. Reverse offers (`open_outreach`)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ GigRadar · Reverse offers                        [← Boards today] [Refresh]   │
│ Each send needs your approval (reverse-offer policy: on-approval).            │
│ ┌─────────┬─────────┬──────────┬──────┬─────────┬─────────┐                  │
│ │ Flagged │ Drafted │ Approved │ Sent │ Replied │ Closed  │  ← .tiles, click  │
│ │   14    │    3    │    1     │  6   │    1    │   2     │    to filter      │
│ └─────────┴─────────┴──────────┴──────┴─────────┴─────────┘                  │
│ ┌──────────────────────────┬─────────────┬──────────┬──────────────────────┐ │
│ │ Company · from role      │ Size        │ Status   │ Next                  │ │
│ ├──────────────────────────┼─────────────┼──────────┼──────────────────────┤ │
│ │ Gamma Labs               │ 50-200      │ drafted  │ [Review pitch]        │ │
│ │  Sr Dir Platform (P4) ↗  │             │          │                       │ │
│ │ Delta Health             │ size unknown│ approved │ [Open DealFrame in T3]│ │
│ │ Epsilon                  │ 200-1k      │ sent 12/16│ waiting · 3d         │ │
│ └──────────────────────────┴─────────────┴──────────┴──────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────┘
```

**Review pitch** opens an in-app editor in the Draft review style: pitch text in a textarea, with
Approve and Reject. **Open DealFrame in T3** uses the F2 sendMessage pattern. "Sent" needs the
recorded sequence URL, shown as a copyable link. A "size unknown" badge is muted, never hidden and
never shown as small.

---

## 4. Charts: hand SVG, no library

**Build them server-side as a layout model, draw them in the client with `createElementNS`.** A
pure TS function in `src/lib/metrics/` (for example `platformLevelChartModel(rows, levels,
{groupBy, range})`) returns rows such as `{label, total, segments:[{levelId, count}], kind:
"platform"|"other"|"unknown"}` and the legend. `app.js` maps that to `<svg>`, `<rect>` and `<text>`
with `document.createElementNS` and `textContent`. That keeps the existing rule, enforced by
`apps.test.ts`, that the app never writes HTML from data. Never send an SVG string to the app.

**Main chart: horizontal stacked bars.** One row per apply platform (or discovery board, through
the `Applied on | Found on` toggle), and one segment per level.
- Geometry at 696px: label column 150px, bar area about 470px, count column 56px, rows 22px with a
  6px gap, and at most 6 named rows plus "Other" plus "Unknown". That is about 260px tall.
- The scale is linear from zero and shared by all rows. Rows sort by total, descending. "Other"
  (the long tail) comes after them. **Unknown is always the last row**, below a divider, never put
  into "Other" and never hidden.
- The total count is printed at the end of every bar. A segment gets its count inside it only when
  it is at least 28px wide. Each segment has a `<title>` ("P2 Full-time exec: 31 on Greenhouse") for
  pointer hover. Tapping a row on touch expands a one-line text breakdown under it, so no value
  needs hover to read.
- **Multi-tag rule:** an application with two apply platforms counts in both rows. The footer
  states the distinct application total and that rule. The discovery side has one board per
  application, so its rows sum to the total.
- Below it, a collapsed "Found on × Applied on" table: discovery boards as rows, apply platforms as
  columns, counts in cells with a faint bar behind each count. That is the "found on GoFractional,
  submitted on BambooHR" view. A Sankey won't read at 696px or on a phone.

**Accessibility:** the `<svg>` has `role="img"` and an `aria-label` sentence ("402 applications;
LinkedIn Easy Apply 212, most P4…"). The same numbers sit in a visually hidden `<table>` next to it.
Nothing animates.

**Health has no chart.** The lights are a table, because a per-board status isn't a quantity.

---

## 5. Color and status conventions

Reuse the app's tokens (`app.css`): `--gr-green`, `--gr-yellow` and `--gr-red` map to T3's
`--color-text-success/warning/danger` with light and dark fallbacks. Add no new raw hex for status.

| State | Glyph | Text label | Color | Rule |
|---|---|---|---|---|
| Worked | ● filled | "worked" / "fully worked" | `--gr-green` | crawl ok or T3 visit today, and applied within budget or zero open fit |
| Partial | ◐ half | "partial" plus the cause | `--gr-yellow` | partial crawl, headless-blocked with no T3 visit, applies blocked or stuck, partial pagination |
| Not worked | ✕ | "not worked" plus the cause | `--gr-red` | no crawl and no visit by end of day, or errors two days running |
| Not yet today | ◌ dashed | "not yet today" | `--gr-text-2` | before the board's first scheduled slot. Never red at 07:00. |
| No data | ○ hollow | "no data" | `--gr-text-2` | no `source_runs` rows yet (new or just-tagged board) |
| Stuck application | ⚠ plus a reason chip | "CAPTCHA", "Sign-in", "Verification", "Question", "Form failed", "Page error" | `--gr-red` band and border | always above the lights |

- Status is never shown by color alone. Every light carries a glyph and a word. That keeps the
  table WCAG 1.4.1-safe and readable in grayscale.
- **Priority levels must not use green, amber or red**, because those mean health and tier. Use
  one sequential ramp from `--gr-accent` through `color-mix(in srgb, var(--gr-accent) N%,
  var(--gr-bg))`, with N stepping down by index (for example 100/72/50/32 for four levels). The
  ramp is computed from the configured count, since levels are owner-defined 1..n, not a fixed
  four. "No level" uses `--gr-text-2` at about 30% with a diagonal-hatch `<pattern>`, so it reads
  as "missing" even in grayscale. Check that each step stays 3:1 against `--gr-bg` in both themes
  (WCAG 1.4.11 non-text contrast). Where the lightest step fails, outline the segments with
  `--gr-border`.
- The level badge in Shortlist and Gig detail is an outlined pill "P1" with the ramp color as a
  left swatch and the config label as its `title`. It sits next to the tier badge and looks
  different from it.
- Copy uses the configured label and "Priority P1…Pn". The UI never says "ladder" or "tier" for
  levels. (Grill V3: pick the term once, then use it in config, MCP text, UI and docs.)

---

## 6. Empty and unknown states

| Case | What the UI shows |
|---|---|
| Nothing stuck | One quiet line: "Nothing stuck. ✓" No empty card. The red band appears only when there is something stuck, so it keeps its meaning. |
| More than 3 stuck | The 3 oldest show in full, then "+N more stuck [Show]". The count in the band is always the full number. |
| 65% of gigs have no rate | Shown as the "No level" segment, with the cause broken out in the row's expanded text: "No level 140: no posted rate 96, type unknown 31, other 13". A "no rate" gig is never placed in a level by the UI and never counted as P4. Gig detail says "No posted rate, so no level from pay. Placed by title: P3." The reasons come from `assignPriorityLevel`. |
| Unknown discovery board (history before tagging, 553 on `linkedin-feed`) | An explicit "Unknown" row, last, with a one-time footnote: "Applications recorded before board tagging (Dec 2026) have no discovery board." Never dropped, never merged into "Other". |
| Placeholder or partial source (fractionalfinders page 1 of 7, Fractionus placeholder rates) | The light can't be green. It shows "partial: page 1 of 7" or "rates are placeholders". This needs the health model to carry a `coverage: "complete"|"partial"` flag (grill H2). The UI can't infer it. |
| No levels configured | The chart becomes a plain single-color bar per platform, with the note "Set priority levels to break this down. Ask me to set them up." That note is a `sendMessage` button. |
| No boards configured or no data yet | Section empty state: "No board runs recorded yet. The first slot today is at 08:00." |
| No reverse-offer candidates | "No candidates yet. Full-time P4 roles at companies under the size limit show up here." |
| A tool error or a declined consent | The existing banner-error pattern, with Dismiss. |

---

## 7. Carrying into the plugin epic

- The surface-neutral parts are the whole data layer: `listStuckApplications()`,
  `getBoardHealth(day)`, `platformLevelChartModel()`, `listOutreachCandidates()`, and the
  `open_boards`, `open_outreach` and `get_board_health` tools. The views are `ui://` resources
  served by the MCP server, so they ship with any T3 install. Add them to `t3/gigradar-plugin.json`
  `apps` (a test checks that list) and to `docs/mcp-setup.md`'s MCP Apps table.
- `app.js` is 779 lines and will pass about 1,400 with these screens. Before adding them, split it
  into per-screen files (`ui/screens/boards.js`, `outreach.js`, `today.js`, …) that `html.ts`
  concatenates in a fixed order. There is still no build step, the `npm run mcp` contract holds,
  and the plugin epic gets screens it can move one at a time.
- Upstream T3 PR (from F2): `ui/open-preview`, or `openLink` routed to the preview side tab. This
  is the one host change the plugin epic needs so that "Open in T3 tab" is one click with no chat
  message. Track it as a plugin-epic dependency, and use the sendMessage fallback until it lands.
- If #471 or Janus needs a route, `/boards?embed=janus` renders the same chart model in React (the
  hand-SVG mapping in TSX) and lists itself in `public/pantheon-web-plugin.json` `surfaces`. It must
  not get its own aggregation. One model with two thin renderers keeps the numbers identical.
- Visual verification: there is no recorded run inside T3 yet (t3-integration.md says so). Add one
  manual check to the plan: open `open_boards` in a T3 thread in light and dark at the default
  width and at phone width, take a `preview_snapshot` or screenshot, and attach it to the PR.

---

## 8. Scale call

`in-planning`. That covers two new screens (Boards today, Reverse offers) in the existing document
and styles, plus edits to Shortlist, Gig detail and Today. The brand system already exists
(`.pHive/brand/brand-system.yaml`, tokens.json), and the app already has its own token layer.
This is about a day of design. The text specs above are enough to write stories from.

Re-raise as `pre-exec` (`ui:major`) if planning keeps a `/boards` Next route as well as the MCP
Apps, because two renderers and the Janus surface make it three surfaces. Also re-raise if the
`app.js` split and the Today/Engagements renderer fix are folded in and grow past one story each.

Suggested UI stories (topic areas): `stuck-in-today-and-boards`, `board-lights-table`,
`platform-level-chart`, `outreach-screen`, `level-badge-and-ignore-reason`,
`apps-render-coverage-test`, `rule0-open-in-t3-tab-helper`.
