// The door for other agents of the same owner (PANT-4817). They read who may
// suit their product; the owner picks on the dashboard; only then does the
// email address of the picked people come out. Never a phone number, a note, a
// rating or the text of a message. Nothing here sends.
import { redactContactDetails } from "../people/index.js";
import { getPerson, getRelationshipContext, listPeople, type StoredPerson } from "../store/people.js";
import { withTransaction } from "../store/db.js";
import { activeHolds, addHold, agentPicks, countReservations, datedEvents, endHolds, isRealDay, nowOf, openTwoToday, picksOf, setAgentPick } from "../store/two-today.js";
import { contactCheck, samePerson, type ContactCheck } from "./check.js";
import { mentions } from "./rank.js";
import type { TwoContext } from "./room.js";
import { addDays, addWorkingDays, localDay, morningOf } from "./working-days.js";

export const RESERVE_DAYS = 14;
export const MAX_RESERVE_DAYS = 30;
export const MAX_RESERVED = 20;

export interface DoorContact {
  personId: number; name: string; role: string | null; company: string | null; profileLink: string | null;
  howTheOwnerKnowsThem: string; whyTheyFit: string;
  picked: boolean;
  /** Only for people the owner picked for this agent, and only while they may be written to. */
  email?: string | null;
  state: ContactCheck["state"];
  reservedUntil: string | null;
}

export function agentOf(agentId: string, ctx: TwoContext) {
  const agent = ctx.settings.agents.find((item) => item.id === agentId);
  if (!agent) throw new Error(`No agent "${agentId}" is set up. The owner adds it on the Two for today page.`);
  return agent;
}

const handle = (person: StoredPerson, channel: string) => person.handles.find((item) => item.channel === channel)?.handle ?? null;

function howKnown(personId: number, ctx: TwoContext): string {
  const link = getRelationshipContext(personId, ctx);
  if (link.howKnown) return redactContactDetails(link.howKnown);
  if (link.connectionDegree === 1) return "Connected on LinkedIn.";
  if (link.connectionDegree === 2) return "A second-degree connection on LinkedIn.";
  return "No record that they know each other.";
}

/** Any of these can carry an address or a phone number that somebody typed into it. */
const clean = redactContactDetails;
const checkFor = (personId: number, agentId: string, ctx: TwoContext) => contactCheck(personId, { db: openTwoToday(ctx), now: nowOf(ctx), zone: ctx.zone, agentId, forAgent: true });

/** People who suit this agent's product: first those the owner picked, then candidates who may be written to. */
export function doorContacts(agentId: string, ctx: TwoContext, limit = 25): DoorContact[] {
  const agent = agentOf(agentId, ctx);
  const db = openTwoToday(ctx);
  const today = localDay(nowOf(ctx), ctx.zone);
  const events = agent.words?.length ? datedEvents(addDays(today, -ctx.settings.maxAgeDays), today, { db }) : [];
  const picks = new Set(picksOf(agentId, { db }));
  const fits = listPeople({}, { db }).flatMap((person) => {
    const role = agent.roles.findIndex((item) => person.role !== null && mentions(person.role, item));
    if (role === -1 && !picks.has(person.id)) return [];
    const event = person.company && events.find((item) => item.company === person.company!.name && agent.words!.some((word) => mentions(`${item.headline}\n${item.quote}`, word)));
    return [{
      person, rank: (picks.has(person.id) ? 1000 : 0) + (event ? 100 : 0) - role,
      why: [role >= 0 ? `Their role is ${clean(person.role!)}, and ${agent.label} is for ${agent.roles[role]}.` : "The owner picked them.", ...(event ? [`Their company, ${event.occurredOn}: "${clean(event.headline)}" (${event.sourceUrl}).`] : [])].join(" "),
    }];
  }).sort((a, b) => b.rank - a.rank || a.person.id - b.person.id);

  const out: DoorContact[] = [];
  const seen = new Set<number>();
  for (const { person, why } of fits) {
    if (out.length >= limit) break;
    if (seen.has(person.id)) continue;
    const ids = samePerson(person, db);
    ids.forEach((id) => seen.add(id));
    const picked = picks.has(person.id);
    const { state } = checkFor(person.id, agentId, ctx);
    const own = activeHolds(ids, ctx).filter((hold) => hold.holder === agentId);
    if (!picked && (state !== "free" || own.some((hold) => hold.kind === "taken"))) continue;
    out.push({
      personId: person.id, name: clean(person.name), role: person.role && clean(person.role), company: person.company ? clean(person.company.name) : null,
      profileLink: handle(person, "linkedin") ? `https://${handle(person, "linkedin")!.replace(/^https?:\/\//, "")}` : null,
      howTheOwnerKnowsThem: howKnown(person.id, ctx), whyTheyFit: why, picked, state,
      ...(picked && state === "free" ? { email: handle(person, "email") } : {}),
      reservedUntil: own.find((hold) => hold.kind === "reserved")?.until ?? null,
    });
  }
  return out;
}

/** The owner's choice who this agent may write to. Only the dashboard calls it. */
export function pickForAgent(agentId: string, personId: number, picked: boolean, ctx: TwoContext): void {
  withTransaction(openTwoToday(ctx), () => {
    if (picked) {
      agentOf(agentId, ctx);
      const check = checkFor(personId, agentId, ctx);
      if (check.state !== "free") throw new Error(`Not picked: ${check.reasons.map((reason) => reason.text).join(" ")}`);
    }
    setAgentPick(agentId, personId, picked, ctx);
  });
}

/** Free, hold or taken: the same answer for every sender. No reason comes out, only a date when there is one. */
export function askDoor(personId: number, agentId: string | null, ctx: TwoContext): { state: ContactCheck["state"]; until: string | null } {
  if (agentId) agentOf(agentId, ctx);
  const check = contactCheck(personId, { db: openTwoToday(ctx), now: nowOf(ctx), zone: ctx.zone, forAgent: agentId !== null, ...(agentId ? { agentId } : {}) });
  return { state: check.state, until: check.state === "hold" ? check.reasons.map((reason) => reason.until ?? "").sort().at(-1) || null : null };
}

export function reserve(agentId: string, personId: number, until: string | undefined, ctx: TwoContext): { until: string } {
  agentOf(agentId, ctx);
  const today = localDay(nowOf(ctx), ctx.zone);
  const day = until ?? addDays(today, RESERVE_DAYS);
  if (!isRealDay(day) || day <= today || day > addDays(today, MAX_RESERVE_DAYS)) throw new Error(`Give a day within the next ${MAX_RESERVE_DAYS} days.`);
  return withTransaction(openTwoToday(ctx), () => {
    const { state } = askDoor(personId, agentId, ctx);
    if (state !== "free") throw new Error(`Not reserved: this person is ${state === "hold" ? "on hold" : "taken"}.`);
    const mine = activeHolds([personId], ctx).some((hold) => hold.holder === agentId && hold.kind === "reserved");
    if (!mine && countReservations(agentId, ctx) >= MAX_RESERVED) throw new Error(`At most ${MAX_RESERVED} people can be reserved at a time. Release one first.`);
    const at = morningOf(day, ctx.zone);
    addHold({ personId, kind: "reserved", holder: agentId, until: at }, ctx);
    return { until: at };
  });
}

export function release(agentId: string, personId: number, ctx: TwoContext): boolean {
  agentOf(agentId, ctx);
  return endHolds(personId, "reserved", agentId, ctx);
}

/** What happened after an agent wrote, so no other sender writes too. Only about people the owner picked for it. */
export function report(agentId: string, personId: number, outcome: { what: "taken" } | { what: "wait"; until: string } | { what: "no" }, ctx: TwoContext): void {
  agentOf(agentId, ctx);
  withTransaction(openTwoToday(ctx), () => {
    if (!getPerson(personId, ctx)) throw new Error(`No person with id ${personId}`);
    if (!agentPicks([personId], ctx).some((pick) => pick.agentId === agentId)) throw new Error("The owner did not pick this person for that agent.");
    if (outcome.what === "wait") {
      if (!isRealDay(outcome.until) || outcome.until <= localDay(nowOf(ctx), ctx.zone)) throw new Error("Give a day that is still to come.");
      addHold({ personId, kind: "wait", holder: agentId, until: morningOf(addWorkingDays(outcome.until, 0, ctx.settings.holidays), ctx.zone) }, ctx);
    } else addHold({ personId, kind: outcome.what === "no" ? "no" : "taken", holder: agentId }, ctx);
    endHolds(personId, "reserved", agentId, ctx);
  });
}
