import { SOURCE_ORIGINS } from "./origins.js";
import { defineMatchBoard } from "./match-board.js";
import { registerSource } from "./source.js";

/**
 * Jobgether (jobgether.com), PANT-1961: a remote-job aggregator that ranks
 * every offer against the resume and preferences stored on Jobgether. Its
 * offers link out to the employer's ATS (`/offer/<id>/apply?redirect=<ATS>`),
 * so gigs from here merge with the same ATS job from other sources and are
 * applied to through that ATS's driver. See match-board.ts.
 *
 * NOT LIVE-VERIFIED: the page URLs below and the matches/preferences markup
 * are assumptions (no Jobgether account was available); the offer URL shape
 * `/offer/<id>` comes from real Jobgether out-links. Override the pages per
 * install with `settings.pageUrls` / `settings.preferencesUrls`.
 */
export const jobgether = defineMatchBoard({
  id: "jobgether",
  label: "Jobgether",
  origin: "https://jobgether.com",
  allowedOrigins: SOURCE_ORIGINS["jobgether"]!,
  matchesUrls: ["https://jobgether.com/dashboard/matches"],
  preferencesUrls: ["https://jobgether.com/dashboard/preferences"],
  listingPath: "^/offer/((?=[a-z0-9]*\\d)[a-z0-9]{6,})(?:-[^/]*)?/?$",
});

export const jobgetherSource = jobgether.source;

registerSource(jobgetherSource);
