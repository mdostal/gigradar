import { SOURCE_ORIGINS } from "./origins.js";
import { defineMatchBoard } from "./match-board.js";
import { registerSource } from "./source.js";

/**
 * TalentHop (talenthop.com), PANT-1961: an aggregator that scores every job
 * against the resume and preferences stored on TalentHop. Its "Apply" links
 * are redirects (`/r?dest=<encoded ATS URL>`) to the employer's ATS, so gigs
 * from here merge with the same ATS job from other sources and are applied
 * to through that ATS's driver. See match-board.ts.
 *
 * NOT LIVE-VERIFIED: the page URLs, the job path `/jobs/<id>` and the
 * matches/preferences markup are assumptions (no TalentHop account was
 * available); the `/r?dest=` out-link shape comes from real TalentHop alert
 * links. Override the pages per install with `settings.pageUrls` /
 * `settings.preferencesUrls`.
 */
export const talenthop = defineMatchBoard({
  id: "talenthop",
  label: "TalentHop",
  origin: "https://talenthop.com",
  allowedOrigins: SOURCE_ORIGINS["talenthop"]!,
  matchesUrls: ["https://talenthop.com/matches"],
  preferencesUrls: ["https://talenthop.com/profile/preferences"],
  listingPath: "^/jobs?/((?=[a-z0-9-]*\\d)[a-z0-9][a-z0-9-]{3,})/?$",
});

export const talenthopSource = talenthop.source;

registerSource(talenthopSource);
