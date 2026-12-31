// Saves a person that a source named, without losing what is known already (PANT-4817).
import { getCompany, getPerson, linkedinProfileHandle, listPeople, upsertPerson } from "../store/people.js";
import { addPersonName, nowOf, openTwoToday } from "../store/two-today.js";
import { peopleByProfile } from "./check.js";
import type { TwoContext } from "./room.js";

export interface PersonInput { name: string; role?: string | null; profileUrl?: string | null; why?: string; author?: boolean; sharedConnection?: string | null }

/**
 * Keeps a person a source names, and returns their id. A source fills what is
 * empty and never replaces what is saved; another name it uses is kept beside
 * the saved one, so the check still finds an earlier conversation. Null when
 * the record can't be matched safely.
 */
export function keepPerson(person: PersonInput, company: string, ctx: TwoContext): number | null {
  const linkedin = person.profileUrl && /linkedin\.com\/(?:in|pub)\//i.test(person.profileUrl) ? person.profileUrl : null;
  const db = openTwoToday(ctx);
  const known = linkedin ? peopleByProfile(linkedin, db)[0] : undefined;
  const now = nowOf(ctx);
  try {
    if (known !== undefined) {
      const saved = getPerson(known, { db })!;
      upsertPerson({ id: known, ...(person.role && !saved.role ? { role: person.role } : {}), ...(saved.company ? {} : { company: { name: company } }) }, { db, now });
      if (person.name.trim() && person.name.trim() !== saved.name) addPersonName(known, person.name, { db });
      return known;
    }
    // Two people at one company can share a name. Another profile link means another person.
    const at = linkedin ? getCompany({ name: company }, { db }) : undefined;
    const spelled = (name: string) => name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
    const twin = at !== undefined && listPeople({ companyId: at.id }, { db }).some((other) => spelled(other.name) === spelled(person.name) && other.handles.some((item) => item.channel === "linkedin"));
    const saved = upsertPerson({
      name: person.name, company: { name: company }, ...(linkedin ? { handles: [{ channel: "linkedin", handle: linkedinProfileHandle(linkedin) }] } : {}),
    }, { db, now, skipNameMatch: twin });
    if (person.role && !saved.role) upsertPerson({ id: saved.id, role: person.role }, { db, now });
    return saved.id;
  } catch {
    return known ?? null;
  }
}
