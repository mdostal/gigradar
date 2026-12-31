// Who is who at a company (PANT-4817): who leads, who reports to whom, who owns
// the problem, who decides and who can introduce us. What a source does not say
// is left open or marked as guessed, never drawn as a fact.
import { getCompany, getPerson, getRelationshipContext, linkedinProfileHandle, listPeople, type StoredPerson } from "../store/people.js";
import { withTransaction } from "../store/db.js";
import { companyMap, openTwoToday, saveCompanyMap, type Claim, type CompanyMap, type MapPerson } from "../store/two-today.js";
import { isLinkedinProfile, keepPerson, type PersonInput } from "./keep-person.js";
import { mentions, type Offer } from "./rank.js";
import type { TwoContext } from "./room.js";

/** Above this many people, the card shows the part around the person to write to. */
const WHOLE_CHART = 12;

export interface MapPersonInput extends PersonInput {
  /** The source's own id for them. */
  ref?: string;
  /** The `ref`, profile link or name of who they report to. */
  reportsTo?: string | null; reportsToGuessed?: boolean;
  leads?: Claim | boolean; ownsProblem?: Claim | boolean; decides?: Claim | boolean;
  canIntroduce?: boolean; knownThrough?: string | null;
}
export interface MapInput extends Omit<CompanyMap, "people" | "updatedAt"> { people: MapPersonInput[] }

const claim = (value: Claim | boolean | undefined): Claim => (value === true ? "stated" : value || null);
const plain = (value: string) => value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const profile = (value: string | null | undefined) => (value && isLinkedinProfile(value) ? linkedinProfileHandle(value) : null);

/** Everybody whose line upwards leads back to themselves. */
function inLoop(rows: ReadonlyArray<Pick<MapPerson, "personId" | "bossId">>): Set<number> {
  const boss = new Map(rows.map((row) => [row.personId, row.bossId]));
  return new Set(rows.filter(({ personId }) => {
    const seen = new Set<number>();
    for (let at = boss.get(personId); at != null && !seen.has(at); at = boss.get(at)) {
      if (at === personId) return true;
      seen.add(at);
    }
    return false;
  }).map((row) => row.personId));
}

/**
 * Keeps the people and the chart. One made by hand must be clear: a name that
 * fits two people, somebody listed twice or a circle is refused. A provider's
 * unclear lines are left out instead, so one odd row does not cost the chart.
 */
export function recordCompanyMap(input: MapInput, ctx: TwoContext): { saved: boolean; people: Array<PersonInput & { id: number }>; notSaved: string[] } {
  const db = openTwoToday(ctx);
  const refuse = (why: string) => { if (input.byHand) throw new Error(why); };
  return withTransaction(db, () => {
    const notSaved: string[] = [];
    const rows: Array<{ id: number; given: MapPersonInput }> = [];
    const idOf = new Map<MapPersonInput, number>();
    for (const given of input.people) {
      const id = keepPerson(given, input.company, ctx, { correct: input.byHand });
      if (id !== null) idOf.set(given, id);
      if (id === null) notSaved.push(given.name);
      else if (rows.some((row) => row.id === id)) refuse(`${given.name} is in the list twice. Two people with one name each need their own profile link.`);
      else rows.push({ id, given });
    }
    const listed = rows.length;
    const bossOf = (given: MapPersonInput): number | null => {
      const wanted = given.reportsTo?.trim();
      if (!wanted) return null;
      const link = profile(wanted);
      const byRef = input.people.filter((other) => other.ref === wanted);
      const matches = byRef.length > 0 ? byRef : input.people.filter((other) => (link ? profile(other.profileUrl) === link : plain(other.name) === plain(wanted)));
      if (new Set(matches.map((other) => idOf.get(other) ?? other)).size > 1) { refuse(`Two people are called ${wanted}. Give the profile link of the one ${given.name} reports to.`); return null; }
      if (matches[0]) return idOf.get(matches[0]) ?? null;
      const extra = rows.slice(listed).find((row) => plain(row.given.name) === plain(wanted));
      if (extra) return extra.id;
      if (/^https?:|\//i.test(wanted)) { refuse(`Nobody in the list has the profile link ${given.name} reports to.`); return null; }
      // Named as a boss but not listed: they get their own place, with nothing else said about them.
      const id = keepPerson({ name: wanted }, input.company, ctx);
      if (id === null) refuse(`Two people called ${wanted} are saved at ${input.company}. List the one ${given.name} reports to, with a profile link.`);
      if (id !== null && !rows.some((row) => row.id === id)) rows.push({ id, given: { name: wanted } });
      return id;
    };
    const people = rows.slice(0, listed).map(({ id, given }): MapPerson => {
      const bossId = bossOf(given);
      if (bossId === id) refuse(`${given.name} can't report to themselves.`);
      return {
        personId: id, bossId: bossId === id ? null : bossId, bossGuessed: given.reportsToGuessed ?? false, leads: claim(given.leads), owns: claim(given.ownsProblem), decides: claim(given.decides),
        introduces: given.canIntroduce ?? false, knownThrough: given.knownThrough ?? given.sharedConnection ?? null,
      };
    });
    for (const { id } of rows.slice(listed)) people.push({ personId: id, bossId: null, bossGuessed: false, leads: null, owns: null, decides: null, introduces: false, knownThrough: null });
    const loop = inLoop(people);
    if (loop.size > 0) refuse(`These people report to each other in a circle: ${rows.filter((row) => loop.has(row.id)).map((row) => row.given.name).join(", ")}.`);
    const saved = saveCompanyMap({ ...input, people: people.map((row) => (loop.has(row.personId) ? { ...row, bossId: null } : row)) }, ctx);
    const nameOf = new Map(rows.map((row) => [row.id, row.given.name]));
    return {
      saved, notSaved,
      people: rows.slice(0, listed).map(({ id, given }, index) => {
        const boss = people[index]!.bossId;
        return { ...given, id, why: given.why ?? (boss === null ? "" : `reports to ${nameOf.get(boss)}`) };
      }),
    };
  });
}

export interface Mark { label: string; guessed: boolean }
export interface ChartNode {
  person: StoredPerson; place: "first" | "second" | null; marks: Mark[];
  /** The line to the person above is a guess. */
  guessed: boolean;
  reports: ChartNode[];
  /** Direct reports that this view leaves out. */
  hidden: number;
}
export interface Chart {
  company: string;
  /** Null when no source gave the structure: then only the people are known. */
  source: string | null; asOf: string | null; mapUrl: string | null; leftOut: number; total: number;
  roots: ChartNode[];
  /** People whose place is not known. */
  loose: ChartNode[];
}

const LEADER = /(?<![\p{L}])(?:ceo|chief executive(?: officer)?|(?:co-?)?founder|managing director|president)(?![\p{L}])/iu;
const NOT_LEADER = /assistant|office of|chief of staff|vice|deputy|to the|former/i;

/** The chart of a company as the card shows it. */
export function companyChart(company: string, ctx: TwoContext, focus: { first: number; second?: number | null; offer?: Offer | null }): Chart {
  const map = companyMap(company, ctx);
  const saved = map ? undefined : getCompany({ name: company }, ctx);
  const empty = (personId: number): MapPerson => ({ personId, bossId: null, bossGuessed: false, leads: null, owns: null, decides: null, introduces: false, knownThrough: null });
  const rows = map ? [...map.people] : saved ? listPeople({ companyId: saved.id }, ctx).filter((person) => person.role).map((person) => empty(person.id)) : [];
  for (const id of [focus.first, focus.second]) if (id != null && !rows.some((row) => row.personId === id)) rows.push(empty(id));

  const people = new Map(rows.flatMap((row) => { const person = getPerson(row.personId, ctx); return person ? [[row.personId, person] as const] : []; }));
  const known = rows.filter((row) => people.has(row.personId));
  const roleOf = (row: MapPerson) => people.get(row.personId)!.role ?? "";
  const ownerRank = (row: MapPerson) => focus.offer?.owners.findIndex((role) => mentions(roleOf(row), role)) ?? -1;
  // Guesses from the role fill in only what no source says.
  const bestOwner = known.some((row) => row.owns) ? -1 : Math.min(...known.map(ownerRank).filter((rank) => rank >= 0));
  const guessLeader = !known.some((row) => row.leads);
  const marksOf = (row: MapPerson): Mark[] => {
    const leads = row.leads ?? (guessLeader && LEADER.test(roleOf(row)) && !NOT_LEADER.test(roleOf(row)) ? "guessed" : null);
    const owns = row.owns ?? (bestOwner >= 0 && ownerRank(row) === bestOwner ? "guessed" : null);
    return [
      ...(leads ? [{ label: "Leads", guessed: leads === "guessed" }] : []),
      ...(owns ? [{ label: "Owns the problem", guessed: owns === "guessed" }] : []),
      ...(row.decides ? [{ label: "Decides", guessed: row.decides === "guessed" }] : []),
      ...(row.introduces || getRelationshipContext(row.personId, ctx).connectionDegree === 1 ? [{ label: "Can introduce you", guessed: false }] : []),
      ...(row.knownThrough ? [{ label: `Known through ${row.knownThrough}`, guessed: false }] : []),
    ];
  };
  const nodes = new Map(known.map((row): [number, ChartNode] => [row.personId, {
    person: people.get(row.personId)!, place: row.personId === focus.first ? "first" : row.personId === focus.second ? "second" : null,
    marks: marksOf(row), guessed: row.bossGuessed, reports: [], hidden: 0,
  }]));
  const loop = inLoop(known);
  const top: ChartNode[] = [];
  for (const row of known) {
    const boss = row.bossId === null || loop.has(row.personId) ? undefined : nodes.get(row.bossId);
    (boss?.reports ?? top).push(nodes.get(row.personId)!);
  }
  const placed = (node: ChartNode) => node.reports.length > 0 || node.marks.some((mark) => mark.label === "Leads" && !mark.guessed);
  return {
    company: map?.company ?? company, source: map?.source ?? null, asOf: map?.asOf ?? null, mapUrl: map?.mapUrl ?? null, leftOut: map?.leftOut ?? 0, total: known.length,
    roots: top.filter(placed), loose: top.filter((node) => !placed(node)),
  };
}

/** The part of a big chart that matters for the card: everybody marked, and the line above them. Null when the whole chart is small enough. */
export function shortChart(chart: Chart): Chart | null {
  if (chart.total <= WHOLE_CHART) return null;
  const keep = (nodes: ChartNode[]): ChartNode[] => nodes.flatMap((node) => {
    const reports = keep(node.reports);
    return node.place || node.marks.length > 0 || reports.length > 0 ? [{ ...node, reports, hidden: node.reports.length - reports.length }] : [];
  });
  return { ...chart, roots: keep(chart.roots), loose: keep(chart.loose) };
}
