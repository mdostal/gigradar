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

Review the form and submit it yourself. These marketplace entry points
use the browser session to open the listing for review.

## Pay and availability

Add this top-level setting to your local `config.json` to use the
December 3 preferences when generating drafts:

```json
{
  "applicationTerms": {
    "hourlyAsk": 250,
    "hourlyFloor": 100,
    "annualFloor": 250000,
    "availableWeeklyHours": 40
  }
}
```

Drafts use the top of the posted hourly range when available and the
configured hourly ask otherwise. Draft generation stops when the known
hourly or full-time annual ceiling falls below its floor. Review unknown
or differently denominated pay in the browser. Set the corresponding
engagement profiles in Config if you also want those floors to filter
search matches.

## Daily submission volume

The four Today picks are a shortlist. The New roster contains the rest
of the queue. On `dev`, the Auto-fire settings expose configurable
per-source caps and count modeled auto-fire attempts, independent of
these marketplace handoffs. Keep the December 3 cap of ten in the
submit policy until application records can count submissions across
channels (PANT-1843). That count is needed to tell whether raising the
cap increases completed applications and to verify the new limit.
