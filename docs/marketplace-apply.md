# Applying through marketplaces

Open a new listing from Today. Posted pay is ranked by the top of the range
using a 40-hour week and 52-week year to compare hourly and annual rates.
Unpriced listings follow priced ones. Match score and recency break ties.

- **A.Team** — Open a mission with **Apply with profile assist**, then open
  the mission request in the signed-in browser.
- **Catalant** — Enable the Catalant source preset and capture its browser
  session. Generate a proposal draft, then open the project with **Apply
  with profile assist** to review the proposal on Catalant.
- **GoFractional** — Open the board's listing with **Apply with profile
  assist**. Follow its application link to the employer's form when the
  listing redirects externally. Complete any sign-in or browser challenge
  in the browser.
- **Fractionus** — Choose **Open listing to apply** and follow the
  listing's application link in your browser.

These marketplace entry points use the browser session to open the
listing. Whether you send the application yourself or gigradar (or an
agent working with it) sends it follows your `submitPolicy`.

The browser apply engine includes an A.Team mission proposal driver. It can
open a recognised proposal iframe directly and requires a submission
confirmation for the same mission before recording success. The proposal form
and confirmation markers are covered by invented HTML fixtures. They still
need verification against a signed-in A.Team page.

## Pay and availability

Add this top-level setting to your local `config.json` (the numbers below
are placeholders, use your own):

```json
{
  "applicationTerms": {
    "hourlyAsk": 140,
    "hourlyFloor": 90,
    "annualAsk": 210000,
    "annualFloor": 160000,
    "availableWeeklyHours": 30
  }
}
```

- **Asks are what gets quoted.** Drafts quote the top of the posted range
  when there is one, and otherwise `hourlyAsk` (or `annualAsk` for a
  full-time role). With no posted range and no `annualAsk`, a full-time
  draft states no figure and leaves the pay question to you.
- **Proposal form rates use the configured ask.** The A.Team driver uses
  `hourlyAsk` or `annualAsk` for the corresponding USD rate field. A missing
  ask pauses the application so you can configure it.
- **Floors are private filters.** A gig whose posted maximum, in the same
  unit (hourly against `hourlyFloor`, yearly against `annualFloor` for a
  full-time role), is below the floor is not drafted. A posting with only a
  minimum, or pay in another unit, is not filtered. The floor is never sent
  to the model by gigradar's draft generation, never put in the error for a
  skipped gig, and `get_config` masks it, so a draft cannot reveal that you
  would accept less than you ask. Do not save a minimum as a remembered
  answer: saved answers are given to the model as written.
- Review unknown or differently denominated pay in the browser. Set the
  matching engagement profiles in Config if you also want the floors to
  filter search matches.

## Daily submission volume

The four Today picks are a shortlist. The New roster contains the rest
of the queue. How many applications go out per day is your setting:
`submitPolicy.dailyCap` counts recorded applications across every source
and channel in a rolling 24 hours, and the Auto-fire rules carry their own
per-source caps. See "Submit policy" in [ARCHITECTURE.md](ARCHITECTURE.md).
