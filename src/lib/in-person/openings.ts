// Local openings at the employers a career fair lists (#461, PANT-3983).
// Read only: a fair's employer names are matched against stored gigs by the
// same company key the apply dedupe uses, so "Example Co." and "Example
// Company" are one employer. Only gigs you could walk to from the fair count:
// remote gigs, ignored or archived gigs, and gigs no longer listed are left out;
// a gig with coordinates must be inside the owner's radius when one is set.
import { canonicalCompanyKey } from "../apply/dedupe.js";
import { milesBetween } from "../matching/gate.js";
import { listGigs, type DbOption } from "../store/gigs.js";
import type { StoredGig } from "../store/types.js";

export interface FairOpening {
  key: string;
  title: string;
  company: string;
  location: string | null;
  url: string | null;
}

export interface FairEmployer {
  name: string;
  openings: FairOpening[];
}

export interface OpeningsArea {
  home?: { city: string; lat: number; lng: number };
  radiusMiles?: number;
}

const local = (gig: StoredGig, area: OpeningsArea) => {
  if (gig.remote === true || gig.unavailableSince || gig.status === "ignored" || gig.status === "archived") return false;
  if (gig.geo && area.home && area.radiusMiles !== undefined) return milesBetween(area.home, gig.geo) <= area.radiusMiles;
  return true;
};

/**
 * Each fair's employers with the local openings stored for them, keyed by
 * event id. One read of the gig store for every fair on the page.
 */
export function fairOpenings(
  fairs: ReadonlyArray<{ id: number; employers: readonly string[] }>,
  opts: DbOption & OpeningsArea = {},
): Map<number, FairEmployer[]> {
  const out = new Map<number, FairEmployer[]>();
  if (!fairs.some((fair) => fair.employers.length)) {
    for (const fair of fairs) out.set(fair.id, []);
    return out;
  }
  const byCompany = new Map<string, FairOpening[]>();
  for (const gig of listGigs({}, opts)) {
    const company = canonicalCompanyKey(gig.company);
    if (!company || !local(gig, opts)) continue;
    const list = byCompany.get(company) ?? [];
    list.push({ key: gig.key, title: gig.title, company: gig.company ?? "", location: gig.location ?? null, url: gig.url || null });
    byCompany.set(company, list);
  }
  for (const fair of fairs) {
    out.set(fair.id, fair.employers.map((name) => ({ name, openings: byCompany.get(canonicalCompanyKey(name)) ?? [] })));
  }
  return out;
}
