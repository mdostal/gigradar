import { talenthopListing, talenthopOrigin, talenthopPages } from "./talenthop-pages.js";
import { SOURCE_ORIGINS } from "./origins.js";
import { defineMatchBoard } from "./match-board.js";
import { registerSource } from "./source.js";

// Dashboard detail links are listings, even when their label says Apply.
export const talenthop = defineMatchBoard({
  id: "talenthop",
  label: "TalentHop",
  origin: talenthopOrigin,
  allowedOrigins: SOURCE_ORIGINS["talenthop"]!,
  matchesUrls: [talenthopPages.dashboard],
  preferencesUrls: [talenthopPages.alerts, talenthopPages.resumes],
  listingPath: talenthopListing.source,
});

export const talenthopSource = talenthop.source;

registerSource(talenthopSource);
