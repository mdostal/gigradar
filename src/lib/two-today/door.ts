// The door for other agents of the same owner (PANT-4817). Such an agent
// writes in its own name and is no part of the owner's outreach, so when it
// asks it is answered directly: name, email address, role, and how the owner
// knows them. Everybody it is given is marked as taken in the same step.
// Never a phone number, a note, a rating or the text of a message, and never
// anybody in an open conversation, waiting for a date, or who said no.
// Nothing here sends.
import { redactContactDetails } from "../people/index.js";
import { getPerson, getRelationshipContext, listPeople, type StoredPerson } from "../store/people.js";
import { withTransaction } from "../store/db.js";
import { activeHolds, addHold, countReservations, datedEvents, endHolds, heldBy, holdHistory, isRealDay, listRequests, nowOf, openTwoToday } from "../store/two-today.js";
import { contactCheck, peopleByProfile, samePerson, type ContactCheck } from "./check.js";
import { isLinkedinProfile } from "./keep-person.js";
import { mentions } from "./rank.js";
import type { TwoContext } from "./room.js";
import { addDays, addWorkingDays, localDay, morningOf } from "./working-days.js";

export const RESERVE_DAYS = 14;
export const MAX_RESERVE_DAYS = 30;
export const MAX_RESERVED = 20;

/** How many people an agent gets when it doesn't say. */
export const GIVE = 5;
/** An agent that asks in a loop does not walk off with the whole address book. */
export const MAX_GIVEN_A_DAY = 25;

export interface DoorContact {
  personId: number; name: string; role: string | null; company: string | null; profileLink: string | null;
  howTheOwnerKnowsThem: string; whyTheyFit: string;
  state: ContactCheck["state"];
  reservedUntil: string | null;
}
export interface GivenContact extends DoorContact {
  /** Null when nobody may write to them any more, or when the door did not hand them out. */
  email: string | null;
  givenAt: string;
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

const holderIds = (personId: number, ctx: TwoContext) => samePerson(getPerson(personId, ctx)!, openTwoToday(ctx));

function contact(person: StoredPerson, whyTheyFit: string, agentId: string, ctx: TwoContext): DoorContact {
  const ids = holderIds(person.id, ctx);
  const link = handle(person, "linkedin");
  return {
    personId: person.id, name: clean(person.name), role: person.role && clean(person.role), company: person.company ? clean(person.company.name) : null,
    profileLink: link && isLinkedinProfile(link) ? `https://${link.replace(/^https?:\/\//, "")}` : null, howTheOwnerKnowsThem: howKnown(person.id, ctx), whyTheyFit,
    state: checkFor(person.id, agentId, ctx).state,
    reservedUntil: activeHolds(ids, ctx).find((hold) => hold.holder === agentId && hold.kind === "reserved")?.until ?? null,
  };
}

/**
 * Their address, from their own record or another one that is surely theirs:
 * the same profile, or the same name at the same company. The check takes a
 * bare name as the same person to be safe; here that would give away the
 * address of somebody else.
 */
function emailOf(person: StoredPerson, ctx: TwoContext): string | null {
  const own = handle(person, "email");
  if (own) return own;
  const db = openTwoToday(ctx);
  const emails = (people: StoredPerson[]) => [...new Set(people.flatMap((item) => handle(item, "email") ?? []))];
  const link = handle(person, "linkedin");
  const linked = link ? emails(peopleByProfile(link, db).map((id) => getPerson(id, { db })!)) : [];
  if (linked[0]) return linked[0];
  const name = person.name.trim().toLowerCase();
  const named = emails(holderIds(person.id, ctx).map((id) => getPerson(id, { db })!).filter((item) => person.company && item.company?.id === person.company.id && item.name.trim().toLowerCase() === name));
  return named.length === 1 ? named[0]! : null;
}

/** Everybody this agent's product is for, with why, best first. Nobody is checked yet. */
function fitting(agentId: string, ctx: TwoContext): Array<{ person: StoredPerson; why: string }> {
  const agent = agentOf(agentId, ctx);
  const db = openTwoToday(ctx);
  const today = localDay(nowOf(ctx), ctx.zone);
  const events = agent.words?.length ? datedEvents(addDays(today, -ctx.settings.maxAgeDays), today, { db }) : [];
  const reserved = new Set(heldBy("reserved", agentId, ctx).map((hold) => hold.personId));
  return listPeople({}, { db }).flatMap((person) => {
    const role = agent.roles.findIndex((item) => person.role !== null && mentions(person.role, item));
    if (role === -1) return [];
    const event = person.company && events.find((item) => item.company === person.company!.name && agent.words!.some((word) => mentions(`${item.headline}\n${item.quote}`, word)));
    return [{
      person, rank: (reserved.has(person.id) ? 10_000 : 0) + (event ? 100 : 0) - role,
      why: [`Their role is ${clean(person.role!)}, and ${agent.label} is for ${agent.roles[role]}.`, ...(event ? [`Their company, ${event.occurredOn}: "${clean(event.headline)}" (${event.sourceUrl}).`] : [])].join(" "),
    }];
  }).sort((a, b) => b.rank - a.rank || a.person.id - b.person.id);
}

/**
 * Who the agent would be given next. Reading this gives nobody away, so it
 * carries no address. Left out: somebody without an address, whom it could not
 * write to; the second option on an open card; and anybody the owner took back.
 */
export function nextContacts(agentId: string, ctx: TwoContext, limit = GIVE): DoorContact[] {
  const db = openTwoToday(ctx);
  const passed = new Set([
    ...holdHistory(agentId, ctx).filter((hold) => hold.kind === "taken").map((hold) => hold.personId),
    ...listRequests({ statuses: ["suggested"] }, ctx).flatMap((request) => request.secondPersonId ?? []),
  ]);
  const out: DoorContact[] = [];
  const seen = new Set<number>();
  for (const { person, why } of fitting(agentId, ctx)) {
    if (out.length >= limit) break;
    if (seen.has(person.id) || !emailOf(person, ctx)) continue;
    const ids = samePerson(person, db);
    ids.forEach((id) => seen.add(id));
    if (ids.some((id) => passed.has(id))) continue;
    const item = contact(person, why, agentId, ctx);
    if (item.state === "free") out.push(item);
  }
  return out;
}

/**
 * The people this agent has, newest first. The address only while they may
 * still be written to, and only of those the door handed out: reporting
 * somebody as taken is no way around the day's limit.
 */
export function givenContacts(agentId: string, ctx: TwoContext, limit = Infinity): GivenContact[] {
  const why = new Map(ctx.settings.agents.some((item) => item.id === agentId) ? fitting(agentId, ctx).map((item) => [item.person.id, item.why]) : []);
  return heldBy("taken", agentId, ctx).slice(0, limit).map((hold) => {
    const person = getPerson(hold.personId, ctx)!;
    const item = contact(person, why.get(hold.personId) ?? "They were given to this agent earlier.", agentId, ctx);
    return { ...item, email: hold.given && item.state === "free" ? emailOf(person, ctx) : null, givenAt: hold.createdAt };
  });
}

/**
 * The door's answer: the people who fit, with their email address. They are
 * marked as taken in the same step, so nobody else is given them and the
 * owner's own picks pass them by.
 */
export function giveContacts(agentId: string, ctx: TwoContext, limit = GIVE): { people: GivenContact[]; leftToday: number } {
  return withTransaction(openTwoToday(ctx), () => {
    const today = localDay(nowOf(ctx), ctx.zone);
    const givenToday = holdHistory(agentId, ctx).filter((hold) => hold.given && localDay(hold.createdAt, ctx.zone) === today).length;
    const room = Math.max(0, MAX_GIVEN_A_DAY - givenToday);
    const people = nextContacts(agentId, ctx, Math.min(limit, room)).map((item) => {
      const given = { ...item, reservedUntil: null, email: emailOf(getPerson(item.personId, ctx)!, ctx), givenAt: nowOf(ctx) };
      addHold({ personId: item.personId, kind: "taken", holder: agentId, given: true }, ctx);
      holderIds(item.personId, ctx).forEach((id) => endHolds(id, "reserved", agentId, ctx));
      return given;
    });
    return { people, leftToday: room - people.length };
  });
}

/** The owner takes somebody back, also from an agent that is no longer set up. It knows the address already, but is not given them again. */
export const takeBack = (agentId: string, personId: number, ctx: TwoContext): boolean => endHolds(personId, "taken", agentId, ctx);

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

/** What happened after an agent wrote, so no other sender writes too. Only about people it was given or had reserved. */
export function report(agentId: string, personId: number, outcome: { what: "taken" } | { what: "wait"; until: string } | { what: "no" }, ctx: TwoContext): void {
  agentOf(agentId, ctx);
  withTransaction(openTwoToday(ctx), () => {
    if (!getPerson(personId, ctx)) throw new Error(`No person with id ${personId}`);
    const ids = holderIds(personId, ctx);
    if (!holdHistory(agentId, ctx).some((hold) => ids.includes(hold.personId))) throw new Error("That agent was not given this person and did not reserve them.");
    if (outcome.what === "wait") {
      if (!isRealDay(outcome.until) || outcome.until <= localDay(nowOf(ctx), ctx.zone)) throw new Error("Give a day that is still to come.");
      addHold({ personId, kind: "wait", holder: agentId, until: morningOf(addWorkingDays(outcome.until, 0, ctx.settings.holidays), ctx.zone) }, ctx);
    } else if (outcome.what === "no") addHold({ personId, kind: "no", holder: agentId }, ctx);
    else if (!activeHolds(ids, ctx).some((hold) => hold.kind === "taken" && hold.holder === agentId)) {
      if (askDoor(personId, agentId, ctx).state === "taken") throw new Error("Somebody else has them.");
      addHold({ personId, kind: "taken", holder: agentId }, ctx);
    }
    endHolds(personId, "reserved", agentId, ctx);
  });
}
