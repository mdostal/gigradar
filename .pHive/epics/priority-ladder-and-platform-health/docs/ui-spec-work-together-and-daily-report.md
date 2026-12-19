REVIEW: ui-designer
VERDICT: approve-with-escalation
SCALE_CALL: pre-exec
ESCALATION:
  trigger: ui:major
  placement: pre-exec
  severity: major
  stories: [stuck-work-together-card, today-stuck-band, boards-screen, daily-report-screen, shared-app-components]
  reason: "Three screens are new or rebuilt (Boards, Daily report, Today's stuck band), and they carry a five-state card flow and one component set that all three must share. That is more than a day of design, and the shared components have to exist before the d- and f- app stories start."
  raised_by: ui-designer

# UI spec: "Work on this with me" and the daily report

Inputs: design-discussion §9.1-9.3, vertical-plan slices 0, A, D and F, and my earlier
`review-ui-designer.md` (its sections 3-6 still apply, with the boards tool renamed to
`open_board_health`). Frame0 isn't installed on dragon, so the layouts are ASCII.

Constraints that hold throughout:
- Views are MCP App screens in the one inlined document (slice 0 split, renderer table).
- Data reaches the DOM only through `textContent`, form values and `createElementNS`. Never
  through `innerHTML`, and never as an SVG string.
- Every state is a glyph plus a word.
- Priority levels use the accent ramp only, never green, amber or red.
- No owner numbers appear here. Targets, caps and limits on screen come from the read model, and
  every example below is a placeholder.

---

## 0. One status vocabulary (shared by all three screens)

Define one table, `STATUS`, in `ui/components/status.js`. Every chip, light and row reads from it,
and no screen writes its own label.

| Key | Glyph | Word | Color token | Used for |
|---|---|---|---|---|
| `stuck` | ⚠︎ | Stuck | `--gr-red` | a stuck item with no work row |
| `asked` | ◌ | Asked the agent | `--gr-text-2` | client-only, after **Work on this with me** succeeds (section 1c) |
| `reopened` | ◐ | Tab reopened, your turn | `--gr-yellow` | the work row is `reopened` |
| `owner-cleared` | → | Cleared, agent finishing | `--gr-accent` | the work row is `owner-cleared` |
| `submitted` | ✓ | Submitted | `--gr-green` | terminal |
| `abandoned` | ⊘ | Abandoned | `--gr-text-2` | terminal, can be undone; a decision, not a failure, so never red |
| `worked` / `partial` / `not-worked` / `not-yet` / `no-data` | ● / ◐ / ✕ / ◌ / ○ | as in the review's section 5 | green / yellow / red / text-2 / text-2 | board lights |
| `limit-open` | ● | Open | `--gr-text-2` | a platform under its budget |
| `limit-near` | ◐ | Near limit | `--gr-yellow` | at least 80% of the effective budget used (the threshold is a config default) |
| `limit-closed` | ‖ | Closed until {reset} | `--gr-yellow` | a hit, held until `reset_at` |
| `limit-unknown` | ? | Limit unknown | `--gr-text-2` | no observation and no configured value |
| `held` / `skipped` | ‖ / ⤼ | Held / Skipped | `--gr-text-2` | employer-cap siblings |
| `reply` / `interview` / `rejection` | ✉ / ◆ / ⊘ | Reply / Interview / Rejection | text / accent / text-2 | outcome rows |

Glyph rules:
- Every glyph is followed by its word in the same element.
- Glyphs that platforms draw as emoji (⚠, ✓, ✕) carry U+FE0E (text presentation), so they take
  the token color.
- No emoji anywhere.

---

## 1. The stuck "Work on this with me" flow

### 1a. States and legal transitions

The card renders `state = workRow?.state ?? "stuck"` from `listStuckApplications` joined with
`stuck_work`.

| From → to | Who triggers it | Tool | App consent |
|---|---|---|---|
| stuck → reopened | the agent, after the chat message | `resume_stuck_application` | none in the app (the agent calls it) |
| reopened → owner-cleared | the owner's **I cleared it**, or the agent | `set_stuck_application_state` | T3 asks |
| owner-cleared → reopened | the owner's **Not cleared yet**, or a newer `blocked` report (derived event wins, §9.1) | `set_stuck_application_state`, or automatic | T3 asks / none |
| any open state → submitted | `record_application` auto-resolve | none from the app | none |
| any open state → abandoned | the owner's **Abandon** with a reason | `set_stuck_application_state` | T3 asks |
| abandoned → stuck (**Undo**) | the owner | `set_stuck_application_state {state:"stuck", reason:"undo"}` | T3 asks |

**This adds a requirement to `a-stuck-work-together`.** The state machine must allow
`abandoned → stuck` (undo) and `owner-cleared → reopened` from the owner, and keep both in
transition history. As written, "illegal transitions are refused" would make Undo impossible.

`submitted` is terminal. If the same gig is blocked again later, that is a new generation: a new
card in `stuck`, with the old generation visible only in the daily report timeline.

### 1b. What the card shows in each state

Card anatomy, top to bottom. It is one component, `stuckCard(item, {density})`.

1. **State line:** the state chip (glyph and word), a reason chip ("CAPTCHA", "Sign-in",
   "Verification", "Assessment", "Question", "Form failed", "Page error"), `apply platform ← found
   on`, and the age in the current state ("2h 14m").
2. **Who:** role and company through `textContent`, the level pill (P-label from config, accent
   ramp) and the tier badge.
3. **One action sentence.** It comes from the read model, chosen by (state, reason), and there is
   always exactly one, so the owner never has to work out what to do.
4. **Evidence (muted):** the blocker detail or notice text. It is third-party text, capped in
   length, and prefixed "Text from {platform}:". For `assessment`, it also shows the
   assessment-policy verdict ("Policy: decline (weekend window)").
5. **Buttons**, which depend on the state:

| State | Action sentence (template; placeholders filled by the model) | Primary | Secondary |
|---|---|---|---|
| stuck | "Press Work on this with me. The agent reopens the page in a T3 tab and fills in what it can; you clear the {reason}." For `question`, the sentence is "Answer the question below, or work on it with the agent," and an inline answer field with **Save answer** appears (the existing answer-memory write tool). | **Work on this with me** | Copy link · Open gig · Abandon… |
| asked | "Asked the agent to reopen the tab. Watch the thread; press Check status when it says the tab is open." | **Check status** (read-only refresh, no consent) | Copy link · Abandon… |
| reopened | "Clear the {reason} in the T3 tab, then press I cleared it." Plus "Tab: {host}", where host is the hostname only. | **I cleared it** | Open the tab again · Copy link · Abandon… |
| owner-cleared | "The agent is finishing and submitting. Nothing for you to do." If a newer block arrived, a red line instead reads "Blocked again: {reason} at {time}." | none | Not cleared yet · Abandon… |
| submitted | "Submitted at {time}{, confirmation saved}." | none | Open gig |
| abandoned | "Abandoned: {reason}." | none | **Undo** · Open gig |

Terminal cards (submitted, abandoned) collapse to one line and move to a **Closed today**
subsection under the open cards. They stay visible until the end of the local day, so Undo is
reachable, then they leave the live views (the daily report keeps them).

### 1c. Button behavior under RULE 0

**Work on this with me** and **Open the tab again** call the slice 0 helper `openInT3Tab`, which
uses `app.sendMessage`. They never call `app.openLink`, because in T3 desktop that reaches
`shell.openExternal` and opens the system browser.

- The message is built only from trusted fields: `gigKey`, the reason enum, the apply-platform id
  and the stored tab URL. It never carries the role title, company, notice text or blocker detail.
  Those are third-party text, and a sendMessage posts as the owner, so including them would hand
  page text to the agent as an owner instruction. Template:
  `Work on stuck application {gigKey} with me ({reason} on {platformId}). Call resume_stuck_application, then preview_status, reuse or open the T3 side tab at {tabUrl}, pre-fill what you can, and tell me what I need to clear. Leave the tab open.`
- Exactly one consent dialog appears: T3's "Send this message from gigradar?". The app does not
  also call `resume_stuck_application` itself. The agent does, which avoids a second write-tool
  consent and keeps "reopened" true only when the agent actually acted.
- On success, the card switches to the client-only `asked` state. It is labeled, not stored, and
  lost on reload, which is honest because nothing has changed yet. The app does not poll. The
  owner presses **Check status**, or the agent re-opens the screen when it reports back (the
  skill protocol ends with `open_board_health` or `open_today`).
- **Failure paths** use the existing banner-error pattern, and the card does not change:
  - The owner declines the consent: "Not sent."
  - No agent session is running (the host refuses `ui/message`): "The agent session isn't running.
    Copy the link and open it in a T3 side tab, or start the session, then press Work on this
    with me again." **Copy link** is highlighted.
- **Copy link** uses the existing `copyText` with the textarea fallback.
- When the plugin epic's upstream `ui/open-preview` capability lands, the primary button opens the
  side tab directly and still sends the message for the agent. The card states don't change.

### 1d. The abandon and undo paths

- **Abandon…** (ghost button) opens an inline reason strip inside the card. There is no modal,
  because a modal fights autoResize in the iframe.
  - Preset chips: "Assessment not worth it", "Role closed", "Can't get past sign-in", "Not a fit
    after all", "Other…". These are generic core strings, extended by the owner's config
    `stuckAbandonReasons[]`. For an `assessment` blocker whose policy verdict is decline, the
    first chip is preselected.
  - An optional note field, then **Abandon** (danger) and **Cancel**. Abandon stays disabled until
    a chip is chosen, because a reason is required, matching the ignore rule.
  - Abandon does not change the gig's pipeline status. The strip has an unchecked box, "Also
    ignore this gig (same reason)", which calls the status tool with the reason, as a second write
    with its own consent.
- **Undo** sits on the collapsed abandoned line in **Closed today**. It sends
  `abandoned → stuck` with reason "undo", and the full card comes back in `stuck`. From the
  next day, Undo is only on the gig's own page (Gig detail shows "Abandoned stuck attempt
  {date} · Undo"), so the live views stay short.

### 1e. On Today and on Boards, without duplication

There is one component and one source. Each view shows each item once, at a density that fits its
job.

- **Boards** (`open_board_health`) owns the full cards. They come first, under the red band "⚠︎ N
  applications stuck. Each one needs you." The 3 oldest open cards show in full, then "+N more
  [Show]", then **Closed today**.
- **Today** (`open_today`) shows a compact **stuck band**, `stuckCard(item, {density:"row"})`.
  Each item is one row: the state chip, the reason chip, the platform, the role, the age and the
  primary button for that state. At most 3 rows show, followed by "All N on Boards →". That link
  switches screens in place by calling read-only `open_board_health`, so there is no consent and
  Back returns to Today. The row has no evidence line and no secondary buttons. Those live on
  Boards.
- **Today's Needs-you issue list filters out `context.kind = "stuck-application"` issues.**
  Without that filter, each stuck item would show twice on Today: once as a band row and once as
  an issue.
- **The daily report** shows no action cards. It shows a read-only timeline per item (section 2).
  For today's still-open items it shows one link: "Work on it on Boards →".
- The buttons in the Today band call the same handlers as the Boards cards, so the transitions
  can't differ by view.

```
Today, compact band (~720px)
┌──────────────────────────────────────────────────────────────────────────┐
│ ▌⚠︎ 3 stuck                                              All 3 on Boards → │
│ ⚠︎ Stuck · CAPTCHA · BambooHR · Fractional CTO, Acme · 2h  [Work on this with me] │
│ ◐ Tab reopened, your turn · Sign-in · Greenhouse · VP Eng, Beta · 6m  [I cleared it] │
│ ⚠︎ Stuck · Question · Lever · Head of Platform, Gamma · 41m  [Work on this with me] │
└──────────────────────────────────────────────────────────────────────────┘
At phone width each row wraps: chips on line 1, role on line 2, a full-width button on line 3.
```

---

## 2. `open_daily_report`: one day at a time

`ui://gigradar/daily-report.html`, through read-only `open_daily_report({day?})`. The data is
`getDailyReport(day)`. The screen calls no write tool. Stepping days re-calls the same read-only
tool, so T3 asks nothing.

### 2a. Layout at ~720px (content width about 696px)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ GigRadar · Daily report                          [Boards now →] [Today →]     │
│ [‹ Prev]   Thu 18 Dec 2026 · Central time   [Next ›] [Today]                 │
│ ✓ Day closed            (or: ◌ Day in progress · as of 14:05)                │
├──────────────────────────────────────────────────────────────────────────────┤
│ ┌──────────┬──────────┬──────────┬──────────┬───────────┐   summary tiles,   │
│ │ Applied  │ Stuck    │ Replies  │Interviews│ Boards    │   each one scrolls │
│ │ {n} of {t}│ {n} open │ {n}      │ {n}      │ ✕1 ◐2 ●6  │   to its section   │
│ └──────────┴──────────┴──────────┴──────────┴───────────┘                    │
├──────────────────────────────────────────────────────────────────────────────┤
│ 1 Applied by platform and level                                               │
│   [shared platformLevelChart, range = this day; Unknown last; hidden table]   │
├──────────────────────────────────────────────────────────────────────────────┤
│ 2 Daily target                                                                │
│   ████████████▓▓▓▓▓▓▓▒▒▒▒▒░░░░░│      {n} of {target}                         │
│   segments = levels (accent ramp); │ = target tick                           │
│   Stopped by: ‖ LinkedIn closed until 03:00 (limit reached)                   │
├──────────────────────────────────────────────────────────────────────────────┤
│ 3 Platform limits                                                             │
│ Platform    Used  Budget  Budget from               Left  State                │
│ LinkedIn    {u}   {b}     learned (lower than yours) 0    ‖ Closed until 03:00 │
│   ▸ Evidence: found {date} · kind: hit · reset 03:00                          │
│     Text from LinkedIn: "You've reached the daily limit…"                     │
│ Greenhouse  {u}   {b}     your setting               {l}   ● Open              │
│ Ashby       {u}   —       —                          —     ? Limit unknown     │
├──────────────────────────────────────────────────────────────────────────────┤
│ 4 Employer holds                                                              │
│ Acme Corp · cap: {k} open at once                                             │
│   ‖ Held   Head of Data (P3): a higher-level role at this employer is open:   │
│            Fractional CTO (P1)                                                │
│   ⤼ Skipped Eng Manager (P4): rolling-window cap reached until {date}         │
├──────────────────────────────────────────────────────────────────────────────┤
│ 5 Stuck                                                                       │
│ Fractional CTO, Acme · CAPTCHA · BambooHR                                     │
│   ⚠︎ 09:12 Stuck → ◐ 09:20 Tab reopened → → 09:24 Cleared → ✓ 09:26 Submitted  │
│ VP Eng, Beta · Sign-in · Greenhouse        (still open)  Work on it on Boards →│
│   ⚠︎ 13:40 Stuck → ◐ 13:58 Tab reopened                                        │
├──────────────────────────────────────────────────────────────────────────────┤
│ 6 Board check                                                                 │
│   [shared lightsTable, mode "day": Crawled · Fully worked · Applied]          │
├──────────────────────────────────────────────────────────────────────────────┤
│ 7 Replies, interviews and rejections                                          │
│ ✉ Reply      Delta Health · Sr Dir Platform · applied 30 Nov · Greenhouse    │
│ ◆ Interview  Epsilon · CTO (fractional) · round 1 booked for 22 Dec           │
│ ⊘ Rejection  Zeta · VP Eng · applied 2 Dec · LinkedIn                         │
└──────────────────────────────────────────────────────────────────────────────┘
```

Notes:
- **Order** follows the owner's list. It is fixed and never reordered by data, so he learns where
  things are. The summary tiles are the shortcut to any section (`scrollIntoView` inside the
  frame).
- **The day** is the owner's configured local day, and the header names the timezone. **Next** is
  disabled on today. **Today** jumps back.
- **"Applied … of {target}"** in the tile and in section 2 come from the same model field.
- **Target bar:** hand SVG, linear, starting at zero. Segments use the level ramp, and "No level"
  is hatched. The target tick is a 2px `--gr-text` line. Applications past the target run past the
  tick, with "+{n} over target". The "Stopped by" line names the binding limit from the model:
  target reached, the submit-policy cap, a platform budget or the employer caps. Per §9.2 the
  report says which one stopped the day.
- **Budget from** says which number won: "your setting", "learned", or "learned (lower than
  yours)". The evidence row starts collapsed. Notice text is quoted, muted, length-capped and set
  through `textContent`.
- **Employer holds** are grouped by employer, with every held or skipped sibling and its readable
  reason. The level pills use the ramp.
- **Stuck timeline** is one line per generation, with state chips in time order. A past day is
  read-only.
- **Outcome rows** list events that happened on this day, even when the application is older, and
  say "applied {date}". Each row's title opens Gig detail in place.

### 2b. Phone width (≤600px)

- The day stepper is sticky at the top and full width: `‹` and `›` are 44px buttons on each side
  of the date, and **Today** goes on a second line.
- The summary tiles wrap 3 then 2 (the existing `.tiles` rule at this breakpoint).
- Each section is a `<details>`. Only the summary tiles and **Stuck** are open by default, and the
  others show their key number in the summary ("3 Platform limits · 1 closed").
- Tables become stacked cards, the existing pattern: `data-label` before each value, and the
  status chip on its own first line.
- The chart puts the label line above a full-width bar (the shared component's phone mode).
- The stuck timeline wraps one chip per line.

### 2c. Empty and unknown states

The rule is that **0 means measured zero, and "—" with a word means not measured.** The model
carries `known: boolean` per number, and the UI never prints 0 for unknown.

| Case | What shows |
|---|---|
| The day is before `source_runs` or tagging existed | Board check: "○ No data. Board runs were not recorded before {date}." Chart: an "Unknown" row only, with the footnote. Tiles show "—". |
| The day is in progress | "◌ Day in progress · as of {time}". Lights may read "◌ Not yet today". Target: "{n} so far". |
| Nothing applied, with coverage known | "No applications on this day." If the model knows why, the "Stopped by" line says it (every platform closed, no queued items at any level, kill switch on). |
| No daily target set | Section 2 is one line: "No daily target set. Ask me to set one." That is a sendMessage button, the only write-adjacent control on the screen, and it goes through the agent. |
| Priority levels not set (before slice B) | The chart and the target bar are a single color, with "Set priority levels to break this down." |
| Limit unknown | "? Limit unknown. No notice seen and no setting." Used and Left show "—". Never guessed. |
| Only config, no observation | "Budget from: your setting". The evidence row is absent, not empty. |
| Learned limit higher than config | This can't happen: a learned limit only lowers a budget (§9.2c). The row shows "your setting (learned {v} is higher, not used)". |
| No employer caps applied | "No employer caps held anything back on this day." |
| No stuck items | "Nothing got stuck on this day. ✓" |
| Mail not connected | Section 7 header note: "Mail isn't connected, so this counts only replies you or the agent recorded." The counts stay, marked as partial. |
| Unknown platform or board | An explicit "Unknown" row, last, never merged into "Other". |
| Before slice F lands | Sections 2-4 show what dev already knows (configured limits, rate-limited holds, existing cap holds), each marked "learned limits arrive with pacing". No empty boxes pretending to be zero. |

### 2d. Shared components, so the numbers can't differ

Both layers are shared:

- **Read models:** `getDailyReport(day)` calls `getBoardHealth(day)`,
  `platformLevelChartModel({day})`, `listStuckApplications` with `stuck_work`, the limit
  observations, the cap decisions and the stage events. It does no counting of its own. For
  `day = today`, Boards and the report run the same functions on the same inputs.
- **Components** in `ui/components/` (from the slice 0 split): `status.js` (the `STATUS` table),
  `stuckCard.js` (densities `card`, `row`, `timeline`), `lightsTable.js` (modes `live`, `day`),
  `platformLevelChart.js`, `levelPill.js`, `limitRow.js`. No screen formats a count, a glyph or a
  level color itself.
- **Tests** (add to `d-daily-report` and `f-daily-report-pacing`):
  - Model: for today, `getDailyReport(today).boards` deep-equals `getBoardHealth(today)`, and
    `.applied` deep-equals `platformLevelChartModel({day: today})`.
  - Render: render `boards` and `daily-report` from one fixture and compare every element marked
    `data-metric="…"`. They must match (applied total, per-platform counts, stuck open count,
    light counts).
  - The no-`innerHTML` check covers `ui/components/` too.

---

## 3. How Today, Boards and the Daily report divide the work

Each screen answers one question. Its header says it in muted text under the title, and each
header links to the other two (an in-place screen switch through read-only tools, so there is no
consent).

| Screen | The question it answers | Time | What it owns | Actions |
|---|---|---|---|---|
| **Today** (`open_today`) | "What needs me right now?" | now | the stuck band (compact, at most 3), the other Needs-you issues, retainer and invoice alerts, plugin health | stuck primary actions only; link to Boards |
| **Boards** (`open_board_health`) | "Is every board being worked, and what is stuck?" | now (as of) | full stuck cards and the work-together flow, live lights with causes and fixes (Open in T3 tab, Retry source), and the platform chart over a range (default 7 days) | the work-together flow, board fixes, record worked |
| **Daily report** (`open_daily_report`) | "How did a day go?" | one day, past or in progress | outcomes, target, limits with evidence, employer holds, the stuck timeline, the day's board check, replies, interviews and rejections | none, apart from navigation, Open gig and links to Boards |

Rules that keep this clear:
- **Actions live in Today and Boards. The report is read-only.** If the owner wants to act on
  something in the report, it links him to where the action is.
- **No fact gets a second visual form.** A stuck item is a card on Boards, a row on Today and a
  timeline in the report, all from `stuckCard`. A light is always `lightsTable`. Applications by
  platform are always `platformLevelChart`.
- **The agent picks the screen by the question.** The skills (`gigradar`, `gigradar-apply`) map
  "what's stuck / what do I need to do" to `open_today`, "are the boards worked / work on the
  stuck ones" to `open_board_health`, and "daily report / how did yesterday go / why did today
  stop" to `open_daily_report`. Each tool's text summary leads with its own headline: the stuck
  count, then the lights, then the target.
- **Plugin epic:** all three are `ui://` resources with read-only `open_*` tools. Add them to the
  `t3/gigradar-plugin.json` `apps` list (the manifest test pins it). The only host change still
  needed is `ui/open-preview`, which upgrades the one sendMessage button.

---

## 4. Additions to stories (for the TPM)

- **`a-stuck-work-together`:** allow `abandoned → stuck` (undo) and `owner-cleared → reopened`
  (owner), with history. Add the config `stuckAbandonReasons[]`. The read model returns the action
  sentence per (state, reason).
- **`a-stuck-today-block`:** use the compact row density. Filter stuck-kind issues out of Today's
  issue list. Build the sendMessage text from trusted fields only, with a unit test that no
  title, company or notice text reaches it.
- **`d-boards-app-stuck-lights`:** full cards, **Closed today**, the abandon strip and Undo.
- **`d-daily-report` / `f-daily-report-pacing`:** the layout and states above, `known` flags in the
  model, and the parity tests in section 2d.
- **New, in slice 0:** `s0-shared-components`, which adds the `ui/components/` files and the
  `STATUS` table, extracted before any of the screens above are built.
