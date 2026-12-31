// The one check every sender uses before a first message (PANT-4817): the
// daily two, a request for an application, another agent asking for contacts,
// and anything that asks over MCP. It only reads.
import type { DatabaseSync } from "node:sqlite";
import { knownScam } from "../forensics/screen.js";
import { companyMemoryKey, getPerson, getRelationshipContext, linkedinProfileHandle, listInteractions, type StoredPerson } from "../store/people.js";
import type { DbOption } from "../store/gigs.js";
import { activeHolds, agentPicks, openTwoToday, nowOf } from "../store/two-today.js";
import { addDays, localDay } from "./working-days.js";

/** A conversation with a message in this many days is open. */
export const OPEN_CONVERSATION_DAYS = 60;

export const REASON_CODES = [
  "said-no", "wait", "reserved", "taken", "other-agent", "in-progress", "conversation", "application", "client", "warm-list", "networking", "handed-off", "scam", "connected",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export interface CheckReason {
  code: ReasonCode;
  /** For the owner's screen. The door gives the state only. */
  text: string;
  /** Nobody may write now. False: known to the owner, so not a stranger to pick for a first request, but another agent may still ask. */
  stops: "everyone" | "first-message";
  until?: string;
}
export interface ContactCheck {
  state: "free" | "hold" | "taken";
  reasons: CheckReason[];
}
export interface CheckOptions extends DbOption {
  now?: string;
  /** For the dates in the reasons. */
  zone?: string;
  /** A request does not stop itself. */
  requestId?: number;
  /** An agent's own reservation and the owner's pick for it do not stop it. */
  agentId?: string;
  /** For a request about an application, that application is the reason to write. */
  forApplication?: boolean;
  /** The door asks who may be written to at all; the owner knowing somebody is why they are on its list. */
  forAgent?: boolean;
}

const hasTable = (db: DatabaseSync, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
const all = <T>(db: DatabaseSync, sql: string, ...values: (string | number)[]) => db.prepare(sql).all(...values) as unknown as T[];
const CLOSED_STAGES = ["rejected", "withdrawn", "expired", "ghosted"];
const simple = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** The records that carry this LinkedIn profile. Links are stored as they were typed (`www.`, a trailing slash, a query), so they are compared in one form. */
export function peopleByProfile(link: string, db: DatabaseSync): number[] {
  const profile = linkedinProfileHandle(link);
  const slug = profile.replace("linkedin.com/in/", "");
  return all<{ person_id: number; handle: string }>(
    db, "SELECT person_id, handle FROM person_handles WHERE channel = 'linkedin' AND (instr(handle, ?) > 0 OR instr(handle, '%') > 0) ORDER BY person_id", slug,
  ).filter((row) => linkedinProfileHandle(row.handle) === profile).map((row) => row.person_id);
}

/** Every address of these people, with LinkedIn profiles also in their one form. */
const handlesOf = (people: StoredPerson[]): string[] =>
  [...new Set(people.flatMap((person) => person.handles.flatMap((h) => (h.channel === "linkedin" ? [h.handle, linkedinProfileHandle(h.handle)] : [h.handle]))))];

/** Every name these people are known by, in one form. */
const namesOf = (people: StoredPerson[], db: DatabaseSync): Set<string> => new Set(people.flatMap((person) =>
  [person.name, ...all<{ name: string }>(db, "SELECT name FROM two_person_names WHERE person_id = ?", person.id).map((row) => row.name)].map(simple)));

/**
 * Every record that may be this person: the ones with the same LinkedIn
 * profile, and the ones with the same name unless both carry a profile and
 * the profiles differ. Asking a namesake too few is better than writing to
 * somebody twice.
 */
export function samePerson(person: StoredPerson, db: DatabaseSync): number[] {
  const profiles = (id: number) => all<{ handle: string }>(db, "SELECT handle FROM person_handles WHERE person_id = ? AND channel = 'linkedin'", id).map((row) => linkedinProfileHandle(row.handle));
  const own = profiles(person.id);
  const linked = [...new Set([person.id, ...own.flatMap((profile) => peopleByProfile(profile, db))])];
  const known = namesOf(linked.map((id) => getPerson(id, { db })!), db);
  const named = all<{ id: number; name: string }>(db, "SELECT id, name FROM people UNION SELECT person_id, name FROM two_person_names")
    .filter((row) => known.has(simple(row.name)) && (own.length === 0 || profiles(row.id).length === 0)).map((row) => row.id);
  return [...new Set([...linked, ...named])];
}

/** Does stored JSON name this person: a handle as a whole value, or the full name? */
function names(json: string, handles: string[], fullNames: Set<string>): boolean {
  let found = false;
  const visit = (value: unknown): void => {
    if (found) return;
    if (typeof value === "string") {
      const text = simple(value);
      const profile = /linkedin\.com\/(?:in|pub)\/([^/?#\s]+)/i.exec(text);
      found = fullNames.has(text) || handles.includes(text) || (profile !== null && handles.includes(`linkedin.com/in/${profile[1]}`));
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  try {
    visit(JSON.parse(json));
  } catch {
    return false;
  }
  return found;
}

interface InboxThread { id: number; sender: string; person_id: string | null; triage: string; last_message_at: string }

function inboxThreads(db: DatabaseSync, ids: number[], handles: string[], fullNames: Set<string>): InboxThread[] {
  if (!hasTable(db, "unified_inbox_threads")) return [];
  return all<InboxThread>(db, "SELECT id, sender, person_id, triage, last_message_at FROM unified_inbox_threads").filter((thread) => {
    const sender = simple(thread.sender);
    const address = /<([^<>\s]+@[^<>\s]+)>/.exec(sender)?.[1];
    return (thread.person_id !== null && ids.includes(Number(thread.person_id))) || fullNames.has(sender) || handles.includes(sender)
      || (address !== undefined && (handles.includes(address) || fullNames.has(simple(sender.replace(/<[^>]*>/, "").replace(/"/g, "")))));
  });
}

interface CardeaMessage { type: string; occurred_at: string; subject: string | null }

/**
 * Messages Cardea saw with this person that did not reach their history: one
 * it could not match to a job or a person is kept only as an event. Its text
 * is never kept.
 */
function cardeaMessages(db: DatabaseSync, ids: number[], handles: string[], fullNames: Set<string>): CardeaMessage[] {
  if (!hasTable(db, "cardea_events")) return [];
  return all<CardeaMessage & { person_id: number | null; person_key: string | null; status: string; who: string | null }>(db, `
    SELECT type, occurred_at, person_id, person_key, status, json_extract(facts_json, '$.who') AS who, json_extract(facts_json, '$.subject') AS subject
    FROM cardea_events WHERE type IN ('message.received', 'message.sent')`).filter((row) => {
    const known = row.person_id !== null && ids.includes(row.person_id);
    if (known) return row.status !== "applied";
    const key = simple(row.person_key ?? "");
    const profile = /linkedin\.com\/(?:in|pub)\/([^/?#\s]+)/.exec(key);
    return (row.who !== null && fullNames.has(simple(row.who))) || handles.some((handle) => key.endsWith(`:${handle.toLowerCase()}`))
      || (profile !== null && handles.includes(`linkedin.com/in/${profile[1]}`));
  });
}

const NO_TEXT = "(No text was kept. Open the message itself.)";
const TALK = ["inbound-message", "outbound-message", "board-thread", "interview", "call-note"] as const;

export interface Message {
  at: string;
  from: "them" | "you";
  text: string;
  /** Names the record of a step taken here. */
  ref: string | null;
  /** The owner marked this conversation as done. */
  done: boolean;
}

/**
 * Every message with these people, in any place GigRadar knows about. The
 * check before a first message, the look for a reply and the conversation on
 * the screen all read this one list, so none of them can miss what another sees.
 */
function messagesWith(people: StoredPerson[], db: DatabaseSync): Message[] {
  const [ids, handles, fullNames] = [people.map((p) => p.id), handlesOf(people), namesOf(people, db)] as const;
  const from = (inbound: boolean) => (inbound ? "them" as const : "you" as const);
  const noted = listInteractions({ personIds: ids, kinds: [...TALK] }, { db });
  const refs = new Set(noted.map((item) => item.externalRef));
  return [
    ...noted.map((item) => ({ at: item.occurredAt, from: from(item.kind === "inbound-message" || item.kind === "board-thread"), text: item.summary, ref: item.externalRef, done: false })),
    ...inboxThreads(db, ids, handles, fullNames).flatMap((thread) =>
      all<{ sent_at: string; direction: string; excerpt: string | null }>(db, "SELECT sent_at, direction, excerpt FROM unified_inbox_messages WHERE thread_id = ?", thread.id)
        .map((row) => ({ at: row.sent_at, from: from(row.direction === "inbound"), text: row.excerpt ?? NO_TEXT, ref: null, done: thread.triage === "done" }))),
    // A board's messages also reach the history of a person it could match; those are in `noted` already.
    ...all<{ tracker_id: string; thread_id: string; counterpart: string; last_message_at: string; direction: string; excerpt: string | null }>(
      db, "SELECT tracker_id, thread_id, counterpart, last_message_at, direction, excerpt FROM board_message_threads")
      .filter((row) => fullNames.has(simple(row.counterpart)) && !refs.has(JSON.stringify(["board-thread", row.tracker_id, row.thread_id, row.last_message_at, row.direction])))
      .map((row) => ({ at: row.last_message_at, from: from(row.direction === "inbound"), text: row.excerpt ?? NO_TEXT, ref: null, done: false })),
    ...cardeaMessages(db, ids, handles, fullNames)
      .map((row) => ({ at: row.occurred_at, from: from(row.type === "message.received"), text: `${row.subject ? `${row.subject}. ` : ""}${NO_TEXT}`, ref: null, done: false })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** The whole conversation with this person, oldest first. */
export function messages(personId: number, opts: DbOption = {}): Message[] {
  const db = openTwoToday(opts);
  const person = getPerson(personId, { db });
  return person ? messagesWith(samePerson(person, db).map((id) => getPerson(id, { db })!), db) : [];
}

/** When this person first wrote after `since`, in any place GigRadar knows about. Null when they did not. */
export const wroteSince = (personId: number, since: string, opts: DbOption = {}): string | null =>
  messages(personId, opts).find((message) => message.from === "them" && Date.parse(message.at) > Date.parse(since))?.at ?? null;

export function contactCheck(personId: number, opts: CheckOptions = {}): ContactCheck {
  const db = openTwoToday(opts);
  const person = getPerson(personId, { db });
  if (!person) throw new Error(`No person with id ${personId}`);
  const now = nowOf(opts);
  const openSince = addDays(now.slice(0, 10), -OPEN_CONVERSATION_DAYS);
  const ids = samePerson(person, db);
  const people = ids.map((id) => getPerson(id, { db })!);
  const marks = ids.map(() => "?").join(", ");
  const handles = handlesOf(people);
  const fullNames = namesOf(people, db);
  // Somebody can have moved: the company an event names them for counts as well as the one that is saved.
  const eventCompanies = all<{ company: string }>(db, `SELECT DISTINCT e.company FROM two_events e JOIN two_event_people p ON p.event_id = e.id WHERE p.person_id IN (${marks})`, ...ids);
  const companies = [...new Set([...people.flatMap((p) => (p.company ? [p.company.name] : [])), ...eventCompanies.map((row) => row.company)])];
  const companyKeys = new Set(companies.map(companyMemoryKey));
  const reasons: CheckReason[] = [];
  const add = (code: ReasonCode, text: string, stops: CheckReason["stops"], until?: string) => {
    if (!reasons.some((r) => r.code === code && r.stops === stops)) reasons.push({ code, text, stops, ...(until ? { until } : {}) });
  };

  const dayWords = (until: string) => localDay(until, opts.zone ?? "UTC");
  for (const hold of activeHolds(ids, { db, now })) {
    if (hold.kind === "no") add("said-no", "They said no.", "everyone");
    else if (hold.kind === "wait") add("wait", `They asked to wait until ${hold.until ? dayWords(hold.until) : "they write"}.`, "everyone", hold.until ?? undefined);
    else if (hold.kind === "taken") { if (hold.holder !== opts.agentId) add("taken", `${hold.holder} already writes to them.`, "everyone"); }
    else if (hold.holder !== opts.agentId) add("reserved", `${hold.holder} asked to keep them until ${hold.until ? dayWords(hold.until) : "later"}.`, "everyone", hold.until ?? undefined);
  }
  for (const pick of agentPicks(ids, { db })) {
    if (pick.agentId !== opts.agentId) add("other-agent", `You picked them for ${pick.agentId}.`, "everyone");
  }

  const requests = all<{ id: number; status: string; person_id: number; company: string | null; event_company: string | null }>(db, `
    SELECT r.id, r.status, r.person_id, c.name AS company, e.company AS event_company FROM two_requests r JOIN people p ON p.id = r.person_id
    LEFT JOIN companies c ON c.id = p.company_id LEFT JOIN two_events e ON e.id = r.event_id WHERE r.status <> 'skipped'`).filter((r) => r.id !== opts.requestId);
  for (const request of requests) {
    if (ids.includes(request.person_id)) {
      if (request.status === "declined") add("said-no", "They said no.", "everyone");
      else add("in-progress", "They already have a request from here.", "everyone");
    } else if ([request.company, request.event_company].some((name) => name !== null && companyKeys.has(companyMemoryKey(name))) && request.status !== "declined") {
      add("in-progress", "Somebody else at their company already has a request from here.", "first-message");
    }
  }

  // Applications: their own, and any at the company they work for.
  if (!opts.forApplication) {
    const own = all<{ stage: string }>(db, `SELECT a.stage FROM applications a JOIN person_applications p ON p.gig_key = a.gig_key WHERE p.person_id IN (${marks})`, ...ids);
    for (const { stage } of own) add("application", "They belong to one of your applications.", CLOSED_STAGES.includes(stage) ? "first-message" : "everyone");
    if (companyKeys.size > 0) {
      const applied = all<{ company: string }>(db, `SELECT g.company AS company FROM applications a JOIN gigs g ON g.key = a.gig_key WHERE g.company IS NOT NULL
        UNION SELECT c.name FROM applications a JOIN company_applications l ON l.gig_key = a.gig_key JOIN companies c ON c.id = l.company_id`);
      if (applied.some(({ company }) => companyKeys.has(companyMemoryKey(company)))) add("application", "You applied at their company.", "first-message");
    }
  }

  // Conversations, wherever they were written.
  const talk = (at: string | null, done = false) => add("conversation", "You already wrote with them.", !done && at !== null && at >= openSince ? "everyone" : "first-message");
  for (const message of messagesWith(people, db)) talk(message.at, message.done);
  // A thread can be known before any of its messages is.
  for (const thread of inboxThreads(db, ids, handles, fullNames)) talk(thread.last_message_at, thread.triage === "done");

  if (hasTable(db, "engagements")) {
    for (const client of all<{ client_name: string; status: string; rolodex_ids: string }>(db, "SELECT client_name, status, rolodex_ids FROM engagements")) {
      if (companyKeys.has(companyMemoryKey(client.client_name)) || fullNames.has(simple(client.client_name)) || names(client.rolodex_ids, ids.map(String), fullNames)) {
        add("client", client.status === "ended" ? "They were a client." : "They are a client.", client.status === "ended" ? "first-message" : "everyone");
      }
    }
  }
  if (hasTable(db, "warm_leads")) {
    for (const lead of all<{ status: string }>(db, `SELECT status FROM warm_leads WHERE person_id IN (${marks})`, ...ids)) {
      if (lead.status === "declined") add("said-no", "They said no.", "everyone");
      else if (lead.status !== "dismissed") add("warm-list", "They are on your warm list.", ["needs-context", "replied", "no-reply", "referred"].includes(lead.status) ? "first-message" : "everyone");
    }
  }
  if (hasTable(db, "networking_people")) {
    for (const met of all<{ status: string }>(db, `SELECT o.status FROM networking_people n JOIN networking_opportunities o ON o.id = n.opportunity_id WHERE n.person_id IN (${marks})`, ...ids)) {
      if (met.status !== "dismissed") add("networking", "You met them through networking.", "first-message");
    }
  }

  // Other senders: messages filed for approval, call lists and Cardea's.
  for (const message of all<{ opening: string; state: string; updated_at: string }>(db, "SELECT opening, state, updated_at FROM outreach_messages")) {
    if (["refused", "ended", "failed"].includes(message.state)) continue;
    let recipients = "";
    try {
      const to = (JSON.parse(message.opening) as { message?: { to?: unknown; cc?: unknown } }).message;
      recipients = JSON.stringify([to?.to, to?.cc]);
    } catch { /* an unreadable row names nobody */ }
    if (names(recipients, handles, fullNames)) add("handed-off", "A message to them is filed or was sent.", message.updated_at >= openSince ? "everyone" : "first-message");
  }
  for (const { json } of all<{ json: string }>(db, `SELECT dispatch AS json FROM funnel_batches WHERE dispatch IS NOT NULL
    UNION ALL SELECT payload FROM cardea_handoff_events`)) {
    if (names(json, handles, fullNames)) add("handed-off", "They are on a list that another sender has.", "everyone");
  }

  if ([...companies, undefined].some((company) => people.some((p) => knownScam({ db }, company, p.name))) || handles.some((handle) => knownScam({ db }, undefined, handle))) {
    add("scam", "You marked them or their company as a scam.", "everyone");
  }
  if (ids.some((id) => getRelationshipContext(id, { db }).connectionDegree === 1)) add("connected", "You are already connected.", "first-message");

  const stopping = reasons.filter((reason) => reason.stops === "everyone" || !opts.forAgent);
  const state = stopping.length === 0 ? "free" : stopping.every((reason) => reason.code === "wait" || reason.code === "reserved") ? "hold" : "taken";
  return { state, reasons: stopping };
}

/** Throws with the reason when a first message may not go to this person. */
export function requireFree(personId: number, opts: CheckOptions = {}): void {
  const check = contactCheck(personId, opts);
  if (check.state !== "free") throw new Error(`No first message: ${check.reasons.map((reason) => reason.text).join(" ")}`);
}
