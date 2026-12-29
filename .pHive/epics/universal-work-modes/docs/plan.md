# Universal work modes: plan (GitHub #461, PANT-3896)

## Goal

One engine, one loop (Find → Apply → Track). The three ways people use
GigRadar (fractional and contract, full-time on the major boards, local and
in person) become **setup presets and source filters**, not app modes. The
public site (`docs/index.html`) shows all three as use-case tabs once they
really work.

## What already exists (checked in this repo on 2026-12-29, `dev` @ 3280ec28)

Most of section 1's board work is already built, so this epic does not
rebuild it:

| #461 asks for | Already there |
| --- | --- |
| Indeed, ZipRecruiter, Dice, Glassdoor, Built In, Wellfound | `src/lib/sources/job-boards.ts` (GitHub #366) |
| LinkedIn | `src/lib/sources/linkedin.ts`, tracker (#291), Easy Apply driver (#242) |
| Ladders | `src/lib/sources/ladders.ts` (#362, #542) |
| Welcome to the Jungle (Otta) | `welcome-to-the-jungle` preset in `src/lib/sources/source-presets.ts` |
| Greenhouse, Lever, Ashby, Workday | presets + `workday-source.ts`, ATS trackers (#365), Greenhouse driver (#237) |
| Dedupe | #245, #475 |
| Scam and repost forensics | #623, #630, `src/lib/forensics/` |
| Role starting points | `src/lib/config/role-templates.ts` (includes broader FTE templates) |
| Home location | `Profile.homeBase {zip, city, lat, lng}`; `Needs.remoteOnly`, `Needs.locations` gate rules |

Not there: **Monster**, **Ethos** (see open question Q1), a **focus preset
picker** that sets sources + needs + role templates in one step, any
**distance/radius** gate, any **local-opening** source, **how-to-apply
actions** on a gig, **career-fair** discovery, and the **Pages use-case tabs**.

## Stories

Stage 1, then stage 2 in parallel, then stage 3. One PR per story, against `dev`.

### 1. Focus presets and the missing boards (`focus-presets-and-board-gaps`)

- `src/lib/config/focus-presets.ts`: three generic presets (Fractional &
  Contract, Full-Time & Major Boards, Local & In-Person). Each is data only:
  which sources to enable, `needs` defaults (for example Local sets
  `remoteOnly: false` and a radius), and which role templates to offer. Same
  shape and test style as `role-templates.ts`: schema-validated, no personal
  criteria.
- Pick one or more presets on first run and in Settings. Picking several
  unions their sources; conflicting `needs` keep the stricter value and say
  so. Applying a preset changes the draft config only; nothing is saved until
  Save. **No mode is stored and no core code branches on a preset.**
- Gate: a `distance` rule using `homeBase.lat/lng` and a new
  `Needs.radiusMiles`, with an explainable reason (`12 mi from home, limit 25`).
  A gig with no coordinates passes with an info reason, never silently dropped.
- Boards: add Monster as a source or custom-LLM preset (read its current
  robots/terms first and record them in the preset comment, as the other
  presets do). Ethos only if Q1 resolves.
- Fixtures with invented data. No live network in tests.

### 2. Local openings with how-to-apply actions (`local-openings-how-to-apply`)

- A `local-openings` source: city/ZIP + radius → openings from local
  employers' own career pages and public directories that allow it.
  Hospitality, retail, trades, clinics, schools/adjunct, small business.
- Every opening is a normal `Gig` with a real per-listing URL (the data
  integrity rule). A lead with no listing page goes to a "check this" list,
  not the gig list.
- `Gig.howToApply`: up to three actions, each shown only when there is
  evidence for it: **Apply online** (URL), **Email / contact hiring
  manager** (a published contact on the listing or the employer's site),
  **Walk in** (address, map link, an off-peak window labelled as an estimate
  with its basis, and the *role* to ask for, never an invented name).
- The Local preset from story 1 turns this source on.
- No Google Maps / Yelp scraping. Official APIs where they exist; otherwise
  open the page in the owner's own tab (same rule as #727).

### 3. Local career fairs and hiring events (`local-career-fairs`)

- Career fairs and employer hiring events in the owner's radius, stored in
  the **same networking/event store** that #727 (PANT-3912) uses, with a
  `career-fair` kind. They show in the In person tab, and the employers at a
  fair link to matching openings from story 2 when there are any.
- Sources: pasted link, calendar/mail already read, and public event feeds
  whose terms allow it (workforce boards, college career centres,
  Eventbrite/Luma where #727's adapters exist).
- Waits for PANT-3912 to merge, so there is one event store, not two.

### 4. Pages use-case tabs (`pages-use-case-tabs`)

- `docs/index.html`: three use-case tabs (Fractional & Consulting |
  Full-Time & Major Boards | Local, Walk-In & Career Fairs / Meetups), reusing
  the page's existing `.tabs` / `.tablist` styles and keyboard-accessible tab
  pattern.
- Every claim on a tab points to a shipped feature. Anything not merged to
  `dev` is not on the page.
- Starts only after stories 1–3 and PANT-3912 are done.

## Open questions for the owner

- **Q1. Which "Ethos" is meant?** Not verified: I found no Ethos source,
  preset or doc in the repo, and the name matches several unrelated
  companies. Story 1 skips Ethos unless the owner names the site (URL).
- **Q2. In-app tabs.** #461 says no mode tabs; #727 (2026-12-28) adds an In
  person tab for networking only. This plan reads that as: career fairs live
  in the In person tab; local *openings* go in the normal gig list, no tab.
