// The loop (PANT-4817): pick two, approve the exact text, record what was
// sent, wait for their yes, and draft one welcome. Nothing here sends: a
// person or another sender does, and only ever the approved text.
import { recordInteraction, getPerson, getRelationshipContext, listPeople, setRelationshipContext, getCompany } from "../store/people.js";
import { withTransaction } from "../store/db.js";
import { getGig } from "../store/gigs.js";
import {
  activeHolds, addHold, companyMap, datedEvents, eventPeople, getEvent, getRequest, insertRequest, isRealDay, listRequests, moveRequest, nowOf, openTwoToday, saveRunnersUp,
  type RequestStatus, type RunnerUp, type TwoEvent, type TwoRequest,
} from "../store/two-today.js";
import { contactCheck, messages, requireFree, samePerson, wroteSince, type Message } from "./check.js";
import { connectionNote, directMessage, laterText, VARIANTS, welcomeText, type DraftFacts, type Variant } from "./draft.js";
import { bestOffer, choosePeople, scoreEvent, type Candidate, type ChosenPerson, type Offer } from "./rank.js";
import { requireRoom, weeklyRoom, type TwoContext } from "./room.js";
import { addDays, addWorkingDays, isWorkingDay, localDay, morningOf, welcomeDueAt } from "./working-days.js";

const MESSAGE_LENGTH = 1900;
const ALREADY = "This request moved on in the meantime. Reload and look again.";

const today = (ctx: TwoContext) => localDay(nowOf(ctx), ctx.zone);

function mustGet(id: number, ctx: TwoContext): TwoRequest {
  const request = getRequest(id, ctx);
  if (!request) throw new Error(`No request with id ${id}`);
  return request;
}

/** One change to a request, all or nothing, and only to the request that was on the page: the text approved there belongs to that person. */
function change(id: number, ctx: TwoContext, write: (request: TwoRequest) => TwoRequest): TwoRequest {
  return withTransaction(openTwoToday(ctx), () => {
    const request = getRequest(id, ctx);
    if (ctx.seen && (!request || request.personId !== ctx.seen.personId || request.channel !== ctx.seen.channel || request.updatedAt !== ctx.seen.updatedAt)) throw new Error(ALREADY);
    return write(mustGet(id, ctx));
  });
}

/** How this request's text is drafted. The owner's own words or an empty note do not carry over to a new draft. */
const draftVariant = (request: TwoRequest): Variant =>
  (VARIANTS as readonly string[]).includes(request.variant) ? request.variant as Variant : VARIANTS[(request.eventId ?? 0) % VARIANTS.length]!;

function move(id: number, from: readonly RequestStatus[], set: Parameters<typeof moveRequest>[2], ctx: TwoContext): TwoRequest {
  if (!moveRequest(id, from, set, ctx)) throw new Error(ALREADY);
  return mustGet(id, ctx);
}

/** A time that was given by hand: real, and not in the future. */
function pastTime(value: string | undefined, ctx: TwoContext, notBefore?: string | null): string {
  const now = nowOf(ctx);
  if (value === undefined) return now;
  const at = Date.parse(value);
  if (Number.isNaN(at)) throw new Error(`"${value}" is not a time`);
  if (at > Date.parse(now) + 60_000) throw new Error("That time is still to come.");
  if (notBefore && at < Date.parse(notBefore)) throw new Error("That is before the message before it.");
  return new Date(at).toISOString();
}

function candidatesFor(event: TwoEvent, ctx: TwoContext): Candidate[] {
  const named = new Map(eventPeople(event.id, ctx).map((person) => [person.personId, person]));
  const company = getCompany({ name: event.company }, ctx);
  const chart = new Map(companyMap(event.company, ctx)?.people.map((row) => [row.personId, row]));
  const ids = new Set([...named.keys(), ...chart.keys(), ...(company ? listPeople({ companyId: company.id }, ctx).map((person) => person.id) : [])]);
  return [...ids].flatMap((personId) => {
    const person = getPerson(personId, ctx);
    if (!person) return [];
    const link = getRelationshipContext(personId, ctx);
    const about = named.get(personId);
    return [{
      personId, name: person.name, role: person.role, author: about?.author ?? false, sharedConnection: about?.sharedConnection ?? chart.get(personId)?.knownThrough ?? null,
      owns: chart.get(personId)?.owns === "stated",
      warm: link.sharedContext ? `you share ${link.sharedContext}` : link.connectionDegree === 2 ? "a connection of somebody you know" : null,
      why: about?.why ?? null,
    }];
  });
}

function factsOf(request: Pick<TwoRequest, "personId" | "eventId" | "offerId" | "gigKey">, ctx: TwoContext): DraftFacts | null {
  const event = request.eventId === null ? undefined : getEvent(request.eventId, ctx);
  const person = getPerson(request.personId, ctx);
  if (!event || !person) return null;
  return { name: person.name, company: event.company, kind: event.kind, headline: event.headline, offer: ctx.settings.offers.find((offer) => offer.id === request.offerId) ?? null };
}

export interface PickResult { day: string; picked: TwoRequest[]; considered: number; note: string | null }

/**
 * Fills today's two. Running it again keeps what is there and fills only an
 * empty place, so a restart or a second click never makes a third.
 */
export function pickToday(ctx: TwoContext): PickResult {
  const db = openTwoToday(ctx);
  const { settings } = ctx;
  const day = today(ctx);
  return withTransaction(db, () => {
    // Yesterday's suggestions nobody approved go back into the pile; the best reason today wins again.
    db.prepare("DELETE FROM two_requests WHERE purpose = 'daily' AND status = 'suggested' AND day < ?").run(day);
    const already = listRequests({ day }, ctx).filter((request) => request.purpose === "daily" && request.status !== "skipped");
    // An earlier one takes one of today's places while it is still to go, and when it went today: two people a day, also after a day off.
    const earlier = listRequests({}, ctx).filter((request) => request.purpose === "daily" && request.day < day);
    const unsent = earlier.filter((request) => request.status === "approved").length;
    const sentToday = earlier.filter((request) => request.sentAt && localDay(request.sentAt, ctx.zone) === day).length;
    const used = new Set((db.prepare("SELECT event_id FROM two_requests WHERE event_id IS NOT NULL").all() as Array<{ event_id: number }>).map((row) => row.event_id));
    const runnersUp: RunnerUp[] = [];
    const good: Array<{ event: TwoEvent; offer: Offer; person: ChosenPerson; second: ChosenPerson | undefined; score: number; reasons: string[] }> = [];
    const events = datedEvents(addDays(day, -settings.maxAgeDays), day, ctx);
    for (const event of events) {
      if (used.has(event.id)) continue;
      const fit = bestOffer(`${event.headline}\n${event.quote}`, settings.offers);
      if (!fit) { runnersUp.push({ eventId: event.id, score: null, whyNot: "Nothing you offer fits its words." }); continue; }
      const people = choosePeople(candidatesFor(event, ctx), fit.offer);
      const strangers = people.map((person) => ({ person, check: contactCheck(person.personId, ctx) }));
      const free = strangers.filter(({ check }) => check.state === "free").map(({ person }) => person);
      const best = free[0] ?? people[0];
      const { score, reasons } = scoreEvent({ kind: event.kind, occurredOn: event.occurredOn!, today: day, maxAgeDays: settings.maxAgeDays, fit, person: best ?? { sharedConnection: null, warm: null } });
      if (!best) runnersUp.push({ eventId: event.id, score, whyNot: `Nobody there is known yet who owns ${fit.offer.label}.` });
      else if (!free[0]) runnersUp.push({ eventId: event.id, score, whyNot: strangers[0]!.check.reasons.map((reason) => reason.text).join(" ") });
      else if (score < settings.minimumScore) runnersUp.push({ eventId: event.id, score, whyNot: `Below your line of ${settings.minimumScore}.` });
      else good.push({ event, offer: fit.offer, person: free[0], second: free[1], score, reasons });
    }
    good.sort((a, b) => b.score - a.score || b.event.occurredOn!.localeCompare(a.event.occurredOn!) || a.event.id - b.event.id);

    const waiting = listRequests({ statuses: ["suggested"] }, ctx).filter((request) => request.purpose === "daily").length;
    const room = Math.max(0, weeklyRoom(ctx).shares.daily.left - waiting);
    const places = Math.max(0, settings.perDay - already.length - unsent - sentToday);
    const picked: TwoRequest[] = [];
    for (const { event, offer, person, second, score, reasons } of good) {
      const full = picked.length >= places ? (unsent > 0 ? "Good, but an approved request from an earlier day goes first." : sentToday > 0 ? "Good, but one from an earlier day went out today and took the place." : "Good, but today's two are stronger.") : picked.length >= room ? "Good, but this week's room for the daily two is used." : null;
      // The first pick can take the person or the company of the next one.
      const check = full ? null : contactCheck(person.personId, ctx);
      if (full || check?.state !== "free") {
        runnersUp.push({ eventId: event.id, score, whyNot: full ?? check!.reasons.map((reason) => reason.text).join(" ") });
        continue;
      }
      const variant = VARIANTS[event.id % VARIANTS.length]!;
      const base = { personId: person.personId, eventId: event.id, offerId: offer.id, gigKey: null };
      picked.push(insertRequest({
        ...base, day, purpose: "daily", personWhy: person.why, secondPersonId: second?.personId ?? null, secondWhy: second?.why ?? null, sharedConnection: person.sharedConnection,
        roleGroup: person.roleGroup, score, reasons, variant, note: connectionNote(factsOf(base, ctx)!, variant, settings.noteMaxLength),
      }, ctx));
    }
    saveRunnersUp(day, runnersUp, ctx);
    const count = already.length + picked.length;
    const note = count >= settings.perDay ? null
      : settings.offers.length === 0 ? "Say what you can help with first, in the settings below. Without it nobody is picked."
      : events.length === 0 ? "No event with a link and a date in the last days. Nobody is picked without one."
      : room < places && good.length > picked.length ? "This week's room for the daily two is used."
      : unsent > 0 && picked.length >= places ? "An approved request from an earlier day is still to be sent, so it takes a place today."
      : sentToday > 0 && picked.length >= places ? "A request from an earlier day went out today, so it takes a place."
      : count === 1 ? "Only one was good enough today." : "Nobody was good enough today.";
    return { day, picked, considered: events.length, note };
  });
}

/** "Connect with this person for my application", added by the owner. Uses its own share of the week. */
export function addForApplication(input: { personId: number; gigKey: string; purpose?: "application" | "held" }, ctx: TwoContext): TwoRequest {
  const db = openTwoToday(ctx);
  return withTransaction(db, () => {
    const person = getPerson(input.personId, ctx);
    if (!person) throw new Error(`No person with id ${input.personId}`);
    const gig = getGig(input.gigKey, ctx);
    if (!gig) throw new Error("That application is not in GigRadar.");
    const purpose = input.purpose ?? "application";
    requireFree(input.personId, { ...ctx, forApplication: true });
    requireRoom(purpose, ctx);
    const note = `Hi ${person.name.split(/\s+/)[0]}, I applied for "${gig.title.replace(/\s+/g, " ").slice(0, 90)}"${gig.company ? ` at ${gig.company.slice(0, 60)}` : ""}. Glad to connect.`;
    return insertRequest({
      day: today(ctx), purpose, personId: input.personId, gigKey: input.gigKey, personWhy: `${person.name}${person.role ? ` is ${person.role}` : ""}. You asked for this request yourself.`,
      reasons: ["For your application."], roleGroup: person.role, variant: "for an application", note: note.length <= ctx.settings.noteMaxLength ? note : "",
    }, ctx);
  });
}

/** Moves a suggestion to the second person, with a fresh draft. */
export function useSecondPerson(id: number, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    if (request.secondPersonId === null) throw new Error("There is no second person for this one.");
    requireFree(request.secondPersonId, { ...ctx, requestId: id });
    const facts = factsOf({ ...request, personId: request.secondPersonId }, ctx);
    const people = request.eventId === null ? [] : eventPeople(request.eventId, ctx);
    const event = request.eventId === null ? undefined : getEvent(request.eventId, ctx);
    const known = event && companyMap(event.company, ctx)?.people.find((row) => row.personId === request.secondPersonId)?.knownThrough;
    const role = getPerson(request.secondPersonId, ctx)?.role ?? null;
    const variant = facts ? draftVariant(request) : request.variant;
    return move(id, ["suggested"], {
      personId: request.secondPersonId, personWhy: request.secondWhy ?? "", secondPersonId: request.personId, secondWhy: request.personWhy,
      sharedConnection: people.find((person) => person.personId === request.secondPersonId)?.sharedConnection ?? known ?? null, roleGroup: role, variant,
      note: facts ? (request.channel === "direct-message" ? directMessage(facts, ctx.settings.group) : connectionNote(facts, variant as Variant, ctx.settings.noteMaxLength)) : request.note,
    }, ctx);
  });
}

/** Paid LinkedIn (off by default): write directly instead of asking to connect. Same person, event, checks and approval. */
export function setChannel(id: number, channel: TwoRequest["channel"], ctx: TwoContext): TwoRequest {
  if (channel === "direct-message" && !ctx.settings.paidDirectMessages) throw new Error("Direct messages to people you are not connected to are switched off.");
  return change(id, ctx, (request) => {
    const facts = factsOf(request, ctx);
    if (!facts) throw new Error("Only a request that came from an event can change its form.");
    const variant = draftVariant(request);
    const note = channel === "direct-message" ? directMessage(facts, ctx.settings.group) : connectionNote(facts, variant, ctx.settings.noteMaxLength);
    return move(id, ["suggested"], { channel, note, variant }, ctx);
  });
}

function cleanText(text: string, maxLength: number): string {
  const value = text.replace(/\r\n/g, "\n").trim();
  if (value.length > maxLength) throw new Error(`That is ${value.length} characters; at most ${maxLength} fit.`);
  if (/\[\[|\]\]/.test(value)) throw new Error("There is still a [[gap]] in the text.");
  return value;
}

/** The owner approves this exact text. Only the dashboard calls it: no tool of an agent can. */
export function approveRequest(id: number, text: string, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    const direct = request.channel === "direct-message";
    if (direct && !ctx.settings.paidDirectMessages) throw new Error("Direct messages to people you are not connected to are switched off.");
    const approved = cleanText(text, direct ? MESSAGE_LENGTH : ctx.settings.noteMaxLength);
    if (direct && !approved) throw new Error("A direct message needs a text.");
    requireFree(request.personId, { ...ctx, requestId: id, forApplication: request.purpose !== "daily" });
    if (!direct) requireRoom(request.purpose, ctx);
    const variant = approved === "" ? "no note" : approved === request.note.trim() ? request.variant : "own words";
    return move(id, ["suggested"], { status: "approved", note: approved, variant, approvedText: approved, approvedAt: nowOf(ctx) }, ctx);
  });
}

export function withdrawApproval(id: number, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => request.status === "welcome-approved"
    ? move(id, ["welcome-approved"], { status: "welcome-ready", welcomeApprovedText: null, welcomeApprovedAt: null }, ctx)
    : move(id, ["approved"], { status: "suggested", approvedText: null, approvedAt: null }, ctx));
}

export const skipRequest = (id: number, ctx: TwoContext) => change(id, ctx, () => move(id, ["suggested", "approved"], { status: "skipped", approvedText: null, approvedAt: null }, ctx));

/** What stops a message to somebody we already write to: they said no or not now, or another sender took over. */
function stopped(request: TwoRequest, ctx: TwoContext): string | null {
  const person = getPerson(request.personId, ctx);
  if (!person) return "This person is no longer in GigRadar.";
  const hold = activeHolds(samePerson(person, openTwoToday(ctx)), ctx)[0];
  if (hold) return hold.kind === "no" ? "They said no." : hold.kind === "wait" ? "They asked to wait." : `${hold.holder} writes to them now.`;
  const scam = contactCheck(request.personId, { ...ctx, requestId: request.id }).reasons.find((reason) => reason.code === "scam");
  return scam?.text ?? null;
}

/** The exact text that may go out now, checked again at this moment. */
export function readyToSend(id: number, ctx: TwoContext): { maySend: boolean; text: string | null; why: string | null } {
  const request = mustGet(id, ctx);
  const no = (why: string) => ({ maySend: false, text: null, why });
  if (request.status === "approved") {
    if (request.channel === "direct-message" && !ctx.settings.paidDirectMessages) return no("Direct messages are switched off.");
    const check = contactCheck(request.personId, { ...ctx, requestId: id, forApplication: request.purpose !== "daily" });
    if (check.state !== "free") return no(check.reasons.map((reason) => reason.text).join(" "));
    // Its own place is already counted, so only a week that is over the total stops it.
    const room = weeklyRoom(ctx);
    if (request.channel === "connection" && room.used > room.total) return no("This week's requests are used, also by other senders.");
    return { maySend: true, text: request.approvedText, why: null };
  }
  if (request.status === "welcome-approved") {
    if (wroteSince(request.personId, request.repliedAt ?? request.sentAt!, ctx)) return no("They wrote. Answer that instead.");
    const why = stopped(request, ctx);
    return why ? no(why) : { maySend: true, text: request.welcomeApprovedText, why: null };
  }
  return no("Nothing is approved for this person.");
}

const interaction = (request: TwoRequest, step: string, kind: "outbound-message" | "inbound-message", summary: string, at: string, ctx: TwoContext) => recordInteraction({
  personId: request.personId, ...(request.gigKey ? { gigKey: request.gigKey } : {}), kind, occurredAt: at, summary, source: "two-for-today", externalRef: `two-for-today:${request.id}:${step}`,
}, ctx);

/** Records that the approved text went out. Another text is refused: it was never approved. */
export function recordSent(id: number, input: { text: string; at?: string }, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    const welcome = request.status === "welcome-approved";
    if (!welcome && request.status !== "approved") throw new Error("Nothing is approved for this person, so nothing can have been sent.");
    const approved = welcome ? request.welcomeApprovedText : request.approvedText;
    if (input.text.replace(/\r\n/g, "\n").trim() !== approved) throw new Error("That is not the approved text. Ask for approval of the new text first.");
    const at = pastTime(input.at, ctx, welcome ? request.acceptedAt : null);
    interaction(request, welcome ? `welcome:${at}` : "request", "outbound-message", welcome ? "Sent a welcome message." : request.channel === "connection" ? "Sent a connection request." : "Sent a direct message.", at, ctx);
    return welcome ? move(id, ["welcome-approved"], { status: "welcomed", welcomedAt: at }, ctx) : move(id, ["approved"], { status: "sent", sentAt: at }, ctx);
  });
}

/** They said yes: the timer starts. When they wrote as well, that is answered instead and there is no timer. */
export function recordAccepted(id: number, input: { at?: string }, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    if (request.acceptedAt) return request;
    if (request.channel !== "connection") throw new Error("A direct message is answered, not accepted.");
    if (!request.sentAt) throw new Error("This request was not sent yet.");
    const at = pastTime(input.at, ctx, request.sentAt);
    setRelationshipContext(request.personId, { connectionDegree: 1, degreeSource: "accepted a connection request" }, ctx);
    const { settings, zone } = ctx;
    // A reply that was recorded first stays a reply.
    if (request.status === "replied" || request.status === "later") return move(id, [request.status], { acceptedAt: at }, ctx);
    move(id, ["sent"], { status: "accepted", acceptedAt: at, welcomeDueAt: welcomeDueAt(at, settings.welcomeAfterWorkingDays, settings.holidays, zone) }, ctx);
    noticeReply(mustGet(id, ctx), ctx);
    return mustGet(id, ctx);
  });
}

const LISTENING = ["sent", "accepted", "welcome-ready", "welcome-approved", "welcomed", "later"] as const;

function noticeReply(request: TwoRequest, ctx: TwoContext): boolean {
  const base = request.repliedAt ?? request.sentAt;
  if (!base) return false;
  const at = wroteSince(request.personId, base, ctx);
  return at !== null && moveRequest(request.id, LISTENING, { status: "replied", repliedAt: at, welcomeDueAt: null, ...(request.welcomedAt ? {} : { welcome: null, welcomeApprovedText: null, welcomeApprovedAt: null }) }, ctx);
}

export function recordReplied(id: number, input: { at?: string }, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    if (!request.sentAt) throw new Error("Nothing was sent to them yet.");
    const at = pastTime(input.at, ctx, request.sentAt);
    interaction(request, `reply:${at}`, "inbound-message", "They wrote back.", at, ctx);
    return move(id, LISTENING, { status: "replied", repliedAt: at, welcomeDueAt: null, ...(request.welcomedAt ? {} : { welcome: null, welcomeApprovedText: null, welcomeApprovedAt: null }) }, ctx);
  });
}

/** "Later" means their date, then silence until it, for every sender. */
export function recordLater(id: number, input: { until: string }, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    if (!request.sentAt) throw new Error("Nothing was sent to them yet.");
    if (!isRealDay(input.until) || input.until <= today(ctx)) throw new Error("Give a day that is still to come.");
    const until = morningOf(addWorkingDays(input.until, 0, ctx.settings.holidays), ctx.zone);
    addHold({ personId: request.personId, kind: "wait", holder: "owner", until }, ctx);
    return move(id, [...LISTENING, "replied"], {
      status: "later", laterUntil: until, repliedAt: nowOf(ctx), welcomeDueAt: null, welcome: null, welcomeApprovedText: null, welcomeApprovedAt: null, readAgainAt: null,
    }, ctx);
  });
}

export function recordNo(id: number, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    addHold({ personId: request.personId, kind: "no", holder: "owner" }, ctx);
    return move(id, ["suggested", "approved", ...LISTENING, "replied"], { status: "declined", approvedText: request.sentAt ? request.approvedText : null, welcomeDueAt: null, welcomeApprovedText: request.welcomedAt ? request.welcomeApprovedText : null }, ctx);
  });
}

export function recordResult(id: number, result: "call" | "work", input: { at?: string }, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    if (!request.sentAt) throw new Error("Nothing was sent to them yet.");
    const at = pastTime(input.at, ctx, request.sentAt);
    return move(id, [request.status], result === "call" ? { callAt: request.callAt ?? at } : { workAt: request.workAt ?? at }, ctx);
  });
}

/** The owner answered what they wrote, outside GigRadar. Kept as a message, so their card leaves the list of people to answer. */
export function recordAnswered(id: number, input: { at?: string }, ctx: TwoContext): TwoRequest {
  return change(id, ctx, (request) => {
    if (request.status !== "replied") throw new Error("They did not write, so there is nothing to answer.");
    const at = pastTime(input.at, ctx, request.repliedAt);
    interaction(request, `answer:${at}`, "outbound-message", "You answered them.", at, ctx);
    return request;
  });
}

/** Whether the last word is theirs. */
export const waitsForAnswer = (request: TwoRequest, ctx: TwoContext): boolean => request.status === "replied" && conversation(request.personId, ctx).at(-1)?.from !== "you";

/** What was written with this person, oldest first, to read before the welcome. */
export function conversation(personId: number, ctx: TwoContext): Message[] {
  // The record of a message says that it went out; the approved text says what it said.
  const own = new Map(listRequests({}, ctx).flatMap((request) => [
    [`two-for-today:${request.id}:request`, request.approvedText], [`two-for-today:${request.id}:welcome:${request.welcomedAt}`, request.welcomeApprovedText],
  ] as Array<[string, string | null]>));
  return messages(personId, ctx).map((message) => ({ ...message, text: (message.ref && own.get(message.ref)) || message.text }));
}

/**
 * Approves the welcome's exact text. `conversationRead` is the owner saying
 * they read the whole conversation again; GigRadar also looks for a reply.
 */
export function approveWelcome(id: number, input: { text: string; conversationRead: boolean }, ctx: TwoContext): TwoRequest {
  // A reply that is noticed here must stay noticed, so this is not undone by the error below.
  if (noticeReply(mustGet(id, ctx), ctx)) throw new Error("They wrote in the meantime. Answer that instead.");
  return change(id, ctx, (request) => {
    if (!input.conversationRead) throw new Error("Read the whole conversation again first, then tick the box.");
    const why = stopped(request, ctx);
    if (why) throw new Error(why);
    const text = cleanText(input.text, MESSAGE_LENGTH);
    if (!text) throw new Error("A message needs a text.");
    return move(id, ["welcome-ready"], { status: "welcome-approved", welcome: text, welcomeApprovedText: text, welcomeApprovedAt: nowOf(ctx), readAgainAt: nowOf(ctx) }, ctx);
  });
}

/**
 * Runs every five minutes. Notices replies, and drafts a welcome when its time has
 * come. Each step is one guarded change in the database, so a restart or two
 * copies of the app never draft it twice.
 */
export function followUps(ctx: TwoContext): { replied: number[]; welcomes: number[]; failed: number[] } {
  const db = openTwoToday(ctx);
  const now = nowOf(ctx);
  const out = { replied: [] as number[], welcomes: [] as number[], failed: [] as number[] };
  for (const request of listRequests({ statuses: LISTENING }, ctx)) {
    // One request that fails must not keep the others from theirs; it is tried again in five minutes.
    try {
      withTransaction(db, () => {
        if (noticeReply(request, ctx)) { out.replied.push(request.id); return; }
        const due = request.status === "accepted" ? request.welcomeDueAt : request.status === "later" ? request.laterUntil : null;
        // Off for a few days? Then the draft waits for the next working day too.
        if (!due || Date.parse(due) > Date.parse(now) || !isWorkingDay(today(ctx), ctx.settings.holidays) || stopped(request, ctx)) return;
        const facts = factsOf(request, ctx);
        const person = getPerson(request.personId, ctx);
        const welcome = facts ? (request.status === "later" ? laterText(facts) : welcomeText(facts, ctx.settings.group))
          : [`Hi ${person?.name.split(/\s+/)[0] ?? ""},`, request.status === "later" ? "You asked me to come back to you around now, so here I am." : "Thanks for connecting.", ctx.settings.group].filter(Boolean).join("\n\n");
        if (moveRequest(request.id, [request.status], { status: "welcome-ready", welcome, welcomeDueAt: null }, ctx)) out.welcomes.push(request.id);
      });
    } catch {
      out.failed.push(request.id);
    }
  }
  return out;
}
