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

- Set `askRate` and `privateFloor` on an engagement profile in Config.
  Both use the profile's hourly or annual unit. Drafts and recognized rate
  fields quote the top of a posted range in the requested unit, then the
  profile's ask, then the legacy `applicationTerms` ask if configured.
  A missing ask leaves the rate unanswered.
- The private floor compares against the posted ceiling for the matching
  engagement profile. The queue prioritizes listings that clear a private
  floor, keeps postings with unknown ceilings eligible for review, and
  skips postings below every applicable threshold. A minimum-only posting
  has an unknown ceiling. The floor is masked in gate reasons and MCP
  configuration output.
- Existing top-level floors continue to filter drafts when applicable
  engagement profiles have no private floor. Keep private rates out of
  remembered answers, which are supplied to the model as written.

## Daily submission volume

The four Today picks are a shortlist. The New roster contains the rest
of the queue. How many applications go out per day is your setting:
`submitPolicy.dailyCap` counts recorded applications across every source
and channel in a rolling 24 hours, and the Auto-fire rules carry their own
per-source caps. See "Submit policy" in [ARCHITECTURE.md](ARCHITECTURE.md).
