---
name: gigradar-setup
description: Set up or change a GigRadar profile, search criteria, schedule, resumes and sources with the user in a T3 Code thread, saving only what they approve.
---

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

## Rules for the whole session

- **Propose, show, then save.** Every config change goes through
  `propose_config_edit` first. Show the user its `changes` (path, before,
  after) in plain words, and call `save_config_section` with the *same*
  arguments only after they say yes. If they want something different,
  propose again. Never save on your own initiative.
- **Ask before every other write too**: `add_source`,
  `set_source_enabled`, `ingest_resume`, `remove_resume`.
- **No secrets in the thread.** Never ask the user to paste an API key,
  token, password or cookie, and never put one in a tool argument.
  config.json only holds `"env:VAR_NAME"` references; a raw value is
  refused. Tell the user which variable to set in `.env` (or Portunus)
  and save the `env:VAR_NAME` reference. Don't use T3's `request_secret`
  for GigRadar.
- **Pay floors stay private.** `get_config` and `propose_config_edit`
  show them as `"[redacted]"`; send that back unchanged to keep a floor.
  Only ask for a floor when the user wants to set or change one.
- Out of scope here: capturing a board login, connecting Gmail and
  auto-fire rules. Point the user at the dashboard's `/config` page for
  those (`add_source` returns these as `next` steps).

## 1. See where things stand

Call `get_config`. An empty document `{}` means a fresh install: run
every step below in order. Otherwise ask what the user wants to change
and jump to that step.

## 2. Resume or LinkedIn export (optional, best first)

Ask the user to attach their resume or LinkedIn PDF to their answer
(T3 question attachment). Call `ingest_resume` with the attachment's
absolute path. On a fresh install, ask for the email applications go
out under and pass it as `email` (needed once to store a resume).

- `extracted.roles` / `extracted.skills` are suggestions for the
  profile in step 3. Never quote the resume back at length.
- `resumeSaved: false` explains why (`resumeNotSavedReason`): usually
  the email, or a fresh install that has no profile yet. In that case
  finish step 3, then call `ingest_resume` again.
- `extractionSkippedReason` means no LLM credential is set up: ask for
  roles and skills directly instead.

## 3. Profile and criteria

Ask, one short question at a time:

1. Name, timezone, the roles they want (offer the extracted ones), key
   skills.
2. What kind of work: fractional, contract, full-time; hours per week;
   remote only or not. Offer `list_role_templates` as starting points
   for the role area (core titles, keywords, red keywords).
3. Rates: the minimum they'd take and the rate that justifies more hours,
   per hour or per year.

Build `profile` and `groups` (one group is enough to start; each group
needs at least one engagement profile), then
propose both together: a fresh install needs both in the first save.
Then the schedule (a cron expression; the proposal includes a plain
description) and the toggles (`autoDraftOnScan`, `notifyOnGreenMatch`,
`autoPrepOnApply`).

## 4. Sources

Show `list_source_presets` and the current `list_sources`. For a preset
the user picks, call `add_source` with `presetId` (pass `url` to point
an ATS preset such as Greenhouse or Zoho Recruit at one company's page).
For any other listings page, try it with `test_custom_source` first,
then `add_source` with `sourceId` + `url` (+ `hint`). Turn sources on or
off with `set_source_enabled`. Relay the `next` steps `add_source`
returns.

## 5. Wrap up

Summarize what was saved. Offer `run_scan` to try the setup, and point
the user at `/config` for login capture or Gmail if a source needs it.
