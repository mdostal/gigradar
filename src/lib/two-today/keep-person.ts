// Saves a person that a source named, without losing what is known already (PANT-4817).
import { getCompany, getPerson, linkedinProfileHandle, listPeople, upsertPerson } from "../store/people.js";
import { addPersonName, nowOf, openTwoToday } from "../store/two-today.js";
import { peopleByProfile } from "./check.js";
import type { TwoContext } from "./room.js";

export interface PersonInput { name: string; role?: string | null; profileUrl?: string | null; why?: string; author?: boolean; sharedConnection?: string | null }

/** A link that merely has linkedin.com somewhere in it is not one. */
export function isLinkedinProfile(link: string): boolean {
  try {
    const { hostname, pathname } = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`);
    return /(^|\.)linkedin\.com$/i.test(hostname) && /^\/(?:in|pub)\/[^/]/i.test(pathname);
  } catch {
    return false;
  }
}

/**
 * Keeps a person a source names, and returns their id. A source fills what is
 * empty and never replaces what is saved; another name it uses is kept beside
 * the saved one, so the check still finds an earlier conversation. Null when
 * the record can't be matched safely: without a profile link, a name that two
 * people at the company have says nothing. `correct` is for what the owner had
 * written down by hand: that role replaces the saved one.
 */
export function keepPerson(person: PersonInput, company: string, ctx: TwoContext, { correct = false } = {}): number | null {
  const linkedin = person.profileUrl && isLinkedinProfile(person.profileUrl) ? person.profileUrl : null;
  const db = openTwoToday(ctx);
  const known = linkedin ? peopleByProfile(linkedin, db)[0] : undefined;
  const now = nowOf(ctx);
  try {
    if (known !== undefined) {
      const saved = getPerson(known, { db })!;
      upsertPerson({ id: known, ...(person.role && (correct || !saved.role) ? { role: person.role } : {}), ...(saved.company ? {} : { company: { name: company } }) }, { db, now });
      if (person.name.trim() && person.name.trim() !== saved.name) addPersonName(known, person.name, { db });
      return known;
    }
    // Two people at one company can share a name. Another profile link means another person.
    const at = getCompany({ name: company }, { db });
    const spelled = (name: string) => name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
    const same = at ? listPeople({ companyId: at.id }, { db }).filter((other) => spelled(other.name) === spelled(person.name)) : [];
    if (!linkedin && same.length > 1) return null;
    const twin = linkedin !== null && same.some((other) => other.handles.some((item) => item.channel === "linkedin"));
    const saved = upsertPerson({
      name: person.name, company: { name: company }, ...(linkedin ? { handles: [{ channel: "linkedin", handle: linkedinProfileHandle(linkedin) }] } : {}),
    }, { db, now, skipNameMatch: twin });
    if (person.role && (correct || !saved.role)) upsertPerson({ id: saved.id, role: person.role }, { db, now });
    return saved.id;
  } catch {
    return known ?? null;
  }
}
