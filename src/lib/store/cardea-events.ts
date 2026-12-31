/**
 * The ledger of what Cardea told gigradar (PANT-4785), and the questions an
 * uncertain match raised. Contract: docs/cardea-events.md. The rules live in
 * src/lib/cardea/; this file only stores and reads.
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { getDb } from "./db.js";
import { resolveGigKey } from "./gigs.js";

interface DbOption {
  db?: DatabaseSync;
}

export type CardeaEventStatus = "applied" | "waiting" | "unmatched" | "stale";

/** What an event is about. A job, a known person, a known company, or several of them. */
export interface CardeaTarget {
  gigKey?: string;
  personId?: number;
  companyId?: number;
}

/** One thing an uncertain event could be about. `ref` is `gig:<key>`, `person:<id>` or `company:<id>`. */
export interface CardeaCandidate {
  ref: string;
  label: string;
  reason: string;
}

export interface StoredCardeaEvent extends CardeaTarget {
  id: number;
  eventId: string;
  type: string;
  account: string;
  channel: string;
  conversationKey: string;
  otherKey: string | null;
  personKey: string | null;
  occurredAt: string;
  receivedAt: string;
  status: CardeaEventStatus;
  matchedBy: string | null;
  questionId: number | null;
  sourceUrl: string | null;
  /** What was read from the event, as src/lib/cardea/ wrote it. */
  facts: unknown;
}

export interface NewCardeaEvent extends CardeaTarget {
  eventId: string;
  messageRef: string | null;
  type: string;
  account: string;
  channel: string;
  conversationKey: string;
  otherKey: string | null;
  personKey: string | null;
  occurredAt: string;
  receivedAt: string;
  status: CardeaEventStatus;
  matchedBy: string | null;
  questionId: number | null;
  sourceUrl: string | null;
  facts: unknown;
}

export interface CardeaQuestion extends CardeaTarget {
  id: number;
  conversationKey: string;
  subject: string;
  candidates: CardeaCandidate[];
  askedAt: string;
  answeredAt: string | null;
  answer: "linked" | "none" | null;
}

type Row = Record<string, string | number | null>;

function target(row: Row): CardeaTarget {
  return {
    ...(row.gig_key !== null ? { gigKey: String(row.gig_key) } : {}),
    ...(row.person_id !== null ? { personId: Number(row.person_id) } : {}),
    ...(row.company_id !== null ? { companyId: Number(row.company_id) } : {}),
  };
}

function toEvent(row: Row): StoredCardeaEvent {
  return {
    id: Number(row.id),
    eventId: String(row.event_id),
    type: String(row.type),
    account: String(row.account),
    channel: String(row.channel),
    conversationKey: String(row.conversation_key),
    otherKey: row.other_key as string | null,
    personKey: row.person_key as string | null,
    occurredAt: String(row.occurred_at),
    receivedAt: String(row.received_at),
    status: row.status as CardeaEventStatus,
    matchedBy: row.matched_by as string | null,
    questionId: row.question_id as number | null,
    sourceUrl: row.source_url as string | null,
    facts: JSON.parse(String(row.facts_json)),
    ...target(row),
  };
}

function toQuestion(row: Row, db: DatabaseSync): CardeaQuestion {
  // A job merged into another since the question was asked is offered as the job that was kept.
  const seen = new Set<string>();
  const candidates = (JSON.parse(String(row.candidates_json)) as CardeaCandidate[])
    .map((c) => (c.ref.startsWith("gig:") ? { ...c, ref: `gig:${resolveGigKey(c.ref.slice(4), { db })}` } : c))
    .filter((c) => !seen.has(c.ref) && seen.add(c.ref));
  return {
    id: Number(row.id),
    conversationKey: String(row.conversation_key),
    subject: String(row.subject),
    candidates,
    askedAt: String(row.asked_at),
    answeredAt: row.answered_at as string | null,
    answer: row.answer as CardeaQuestion["answer"],
    ...target(row),
  };
}

/** The event already on file under this event id, or under the same message (channel, account, message id). */
export function findCardeaEvent(ref: { eventId: string; messageRef?: string | null }, opts: DbOption = {}): StoredCardeaEvent | undefined {
  const db = opts.db ?? getDb();
  const row = (db.prepare("SELECT * FROM cardea_events WHERE event_id = ?").get(ref.eventId)
    ?? (ref.messageRef ? db.prepare("SELECT * FROM cardea_events WHERE message_ref = ?").get(ref.messageRef) : undefined)) as Row | undefined;
  return row && toEvent(row);
}

export function insertCardeaEvent(event: NewCardeaEvent, opts: DbOption = {}): StoredCardeaEvent {
  const db = opts.db ?? getDb();
  const row = db.prepare(`INSERT INTO cardea_events
      (event_id, message_ref, type, account, channel, conversation_key, other_key, person_key, occurred_at, received_at,
       status, matched_by, gig_key, person_id, company_id, question_id, source_url, facts_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`).get(
    event.eventId, event.messageRef, event.type, event.account, event.channel, event.conversationKey, event.otherKey, event.personKey,
    event.occurredAt, event.receivedAt, event.status, event.matchedBy, event.gigKey ?? null, event.personId ?? null, event.companyId ?? null,
    event.questionId, event.sourceUrl, JSON.stringify(event.facts),
  ) as Row;
  return toEvent(row);
}

/** Settles an event that waited on a question. */
export function settleCardeaEvent(id: number, settled: CardeaTarget & { status: CardeaEventStatus; matchedBy: string | null }, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("UPDATE cardea_events SET status = ?, matched_by = ?, gig_key = ?, person_id = ?, company_id = ? WHERE id = ?")
    .run(settled.status, settled.matchedBy, settled.gigKey ?? null, settled.personId ?? null, settled.companyId ?? null, id);
}

/** Every event of the conversations named, oldest first. Keys match either of an event's two conversation keys. */
export function listCardeaConversation(keys: readonly string[], opts: DbOption = {}): StoredCardeaEvent[] {
  if (keys.length === 0) return [];
  const marks = keys.map(() => "?").join(", ");
  return ((opts.db ?? getDb()).prepare(`SELECT * FROM cardea_events WHERE conversation_key IN (${marks}) OR other_key IN (${marks})
    ORDER BY occurred_at, id`).all(...keys, ...keys) as Row[]).map(toEvent);
}

/** The jobs earlier events with this person (same channel and handle) were about. */
/** `except`: leave out events that were matched only in these ways. */
export function gigKeysForCardeaPerson(personKey: string, opts: DbOption & { except?: readonly string[] } = {}): string[] {
  const except = opts.except ?? [];
  return ((opts.db ?? getDb()).prepare(`SELECT DISTINCT gig_key FROM cardea_events WHERE person_key = ? AND gig_key IS NOT NULL AND status = 'applied'
    ${except.length ? `AND COALESCE(matched_by, '') NOT IN (${except.map(() => "?").join(", ")})` : ""}`)
    .all(personKey, ...except) as { gig_key: string }[]).map((row) => row.gig_key);
}

export function listCardeaEvents(filter: { gigKey?: string; questionId?: number; types?: readonly string[] } = {}, opts: DbOption = {}): StoredCardeaEvent[] {
  const where: string[] = [];
  const args: SQLInputValue[] = [];
  if (filter.gigKey !== undefined) { where.push("gig_key = ?"); args.push(filter.gigKey); }
  if (filter.questionId !== undefined) { where.push("question_id = ?"); args.push(filter.questionId); }
  if (filter.types) { where.push(`type IN (${filter.types.map(() => "?").join(", ")})`); args.push(...filter.types); }
  return ((opts.db ?? getDb()).prepare(`SELECT * FROM cardea_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY occurred_at, id`).all(...args) as Row[]).map(toEvent);
}

export function insertCardeaQuestion(input: { conversationKey: string; subject: string; candidates: CardeaCandidate[]; askedAt: string }, opts: DbOption = {}): CardeaQuestion {
  const db = opts.db ?? getDb();
  return toQuestion(db.prepare(`INSERT INTO cardea_questions (conversation_key, subject, candidates_json, asked_at) VALUES (?, ?, ?, ?) RETURNING *`)
    .get(input.conversationKey, input.subject, JSON.stringify(input.candidates), input.askedAt) as Row, db);
}

export function getCardeaQuestion(id: number, opts: DbOption = {}): CardeaQuestion | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT * FROM cardea_questions WHERE id = ?").get(id) as Row | undefined;
  return row && toQuestion(row, db);
}

/** Questions, oldest first; `open` leaves out the answered ones. */
export function listCardeaQuestions(filter: { open?: boolean; conversationKeys?: readonly string[] } = {}, opts: DbOption = {}): CardeaQuestion[] {
  const db = opts.db ?? getDb();
  const where: string[] = [];
  const args: string[] = [];
  if (filter.open) where.push("answered_at IS NULL");
  if (filter.conversationKeys) {
    where.push(`conversation_key IN (${filter.conversationKeys.map(() => "?").join(", ")})`);
    args.push(...filter.conversationKeys);
  }
  return (db.prepare(`SELECT * FROM cardea_questions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id`)
    .all(...args) as Row[]).map((row) => toQuestion(row, db));
}

/** Records the answer once; false when the question was already answered. */
export function closeCardeaQuestion(id: number, answer: CardeaTarget | "none", answeredAt: string, opts: DbOption = {}): boolean {
  const about = answer === "none" ? {} : answer;
  return Number((opts.db ?? getDb()).prepare(`UPDATE cardea_questions SET answered_at = ?, answer = ?, gig_key = ?, person_id = ?, company_id = ?
    WHERE id = ? AND answered_at IS NULL`).run(answeredAt, answer === "none" ? "none" : "linked",
    about.gigKey ?? null, about.personId ?? null, about.companyId ?? null, id).changes) === 1;
}
