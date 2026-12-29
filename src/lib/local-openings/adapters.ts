// The ways gigradar reads a local employer's openings, each with the terms
// it follows (PANT-3982). A new adapter is added here with its terms; the
// test in __tests__/local-openings.test.ts fails for one without them.
//
// Deliberately absent: Google Maps, Yelp and other directory sites. Their
// terms forbid scraping, and gigradar does not read them. An official API
// (USAJOBS, a state job bank) would be its own adapter with its own key in
// config; none ships yet.

export interface LocalAdapterTerms {
  /** When the terms below were last read (ISO date). */
  checkedOn: string;
  /** What the adapter reads, what it may not, and what it records on each gig. */
  summary: string;
  /** Where the rule comes from. */
  basis: string;
}

export interface LocalOpeningsAdapter {
  id: "employer-page" | "owner-tab";
  label: string;
  /** Does gigradar itself make a request? */
  fetches: boolean;
  terms: LocalAdapterTerms;
}

export const LOCAL_OPENING_ADAPTERS: readonly LocalOpeningsAdapter[] = [
  {
    id: "employer-page",
    label: "Employer careers page",
    fetches: true,
    terms: {
      checkedOn: "2026-12-29",
      summary:
        "Reads only a careers page the owner listed in config, one GET per scan, " +
        "and only after that site's robots.txt allows it for the gigradar user agent " +
        "(or `*`). A page robots.txt disallows is not fetched: it becomes a \"check this\" " +
        "lead telling the owner to open it in their own tab. Reads only the schema.org " +
        "JobPosting data the employer publishes for search engines. Each gig records " +
        "the robots.txt verdict it read.",
      basis: "RFC 9309 (robots.txt); schema.org JobPosting is published by employers for machine reading.",
    },
  },
  {
    id: "owner-tab",
    label: "Owner's own tab",
    fetches: false,
    terms: {
      checkedOn: "2026-12-29",
      summary:
        "gigradar makes no request. The owner opens the employer page in their own " +
        "browser and hands its HTML to gigradar (the `read_local_openings_page` MCP tool), " +
        "the same as reading it themselves. Used for pages robots.txt closes to " +
        "gigradar and for pages that need the owner's sign-in.",
      basis: "The owner reads a page they opened themselves; nothing is crawled.",
    },
  },
];

export function localAdapter(id: LocalOpeningsAdapter["id"]): LocalOpeningsAdapter {
  const adapter = LOCAL_OPENING_ADAPTERS.find((a) => a.id === id);
  if (!adapter) throw new Error(`unknown local-openings adapter: ${id}`);
  return adapter;
}
