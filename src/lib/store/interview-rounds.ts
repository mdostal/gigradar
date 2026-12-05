// Interview rounds (#298): the rounds of one application, who they are
// with, what was asked, and each round's own prep packet. A thin typed
// layer over `interview_rounds` and `interview_round_questions`; the rules
// about what a round does to the application's stage and to answer memory
// live in src/lib/apply/interview-rounds.ts.
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

/** "ai-recorded" is an AI-led or one-way recorded interview. "other" is a round whose type is not known yet. */
export const ROUND_TYPES = ["recruiter", "hiring-manager", "technical", "panel", "ai-recorded", "other"] as const;
export type RoundType = (typeof ROUND_TYPES)[number];

/** A round's result once known. No outcome (null) means it has not been decided or has not happened. */
export const ROUND_OUTCOMES = ["advanced", "rejected", "cancelled", "no-show"] as const;
export type RoundOutcome = (typeof ROUND_OUTCOMES)[number];

/** Where the round was learned: the owner, a mail, or a calendar invite. */
export const ROUND_SOURCES = ["manual", "mail", "calendar"] as const;
export type RoundSource = (typeof ROUND_SOURCES)[number];

export interface RoundPerson {
  name?: string;
  email?: string;
  title?: string;
}

export interface RoundQuestion {
  id: number;
  roundId: number;
  question: string;
  /** What the applicant answered, when they recorded it. */
  answer: string | null;
  /** The answer-memory topic the answer was saved under. */
  answerTopic: string | null;
}

export interface StoredInterviewRound<Prep = unknown> {
  id: number;
  gigKey: string;
  type: RoundType;
  /** UTC instant. Always comes with `timeZone`. */
  startsAt: string | null;
  endsAt: string | null;
  /** IANA zone the round was scheduled in. */
  timeZone: string | null;
  people: RoundPerson[];
  link: string | null;
  outcome: RoundOutcome | null;
  /** How it went, in the applicant's words. */
  notes: string | null;
  debriefedAt: string | null;
  externalUid: string | null;
  source: RoundSource;
  evidence: string | null;
  prep: Prep | null;
  prepGeneratedAt: string | null;
  createdAt: string;
  updatedAt: string;
  questions: RoundQuestion[];
}

interface RoundRow {
  id: number;
  gig_key: string;
  type: string;
  starts_at: string | null;
  ends_at: string | null;
  time_zone: string | null;
  people: string;
  link: string | null;
  outcome: string | null;
  notes: string | null;
  debriefed_at: string | null;
  external_uid: string | null;
  source: string;
  evidence: string | null;
  prep: string | null;
  prep_generated_at: string | null;
  created_at: string;
  updated_at: string;
}

interface QuestionRow {
  id: number;
  round_id: number;
  question: string;
  answer: string | null;
  answer_topic: string | null;
}

function toQuestion(row: QuestionRow): RoundQuestion {
  return { id: row.id, roundId: row.round_id, question: row.question, answer: row.answer, answerTopic: row.answer_topic };
}

function toRound(row: RoundRow, questions: RoundQuestion[]): StoredInterviewRound {
  return {
    id: row.id,
    gigKey: row.gig_key,
    type: row.type as RoundType,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    timeZone: row.time_zone,
    people: JSON.parse(row.people) as RoundPerson[],
    link: row.link,
    outcome: row.outcome as RoundOutcome | null,
    notes: row.notes,
    debriefedAt: row.debriefed_at,
    externalUid: row.external_uid,
    source: row.source as RoundSource,
    evidence: row.evidence,
    prep: row.prep === null ? null : (JSON.parse(row.prep) as unknown),
    prepGeneratedAt: row.prep_generated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    questions,
  };
}

/** The fields of a round a caller may set. In an update, `undefined` keeps the stored value and `null` clears it. */
export interface RoundFields {
  type?: RoundType;
  startsAt?: string | null;
  endsAt?: string | null;
  timeZone?: string | null;
  people?: RoundPerson[];
  link?: string | null;
  outcome?: RoundOutcome | null;
  notes?: string | null;
  debriefedAt?: string | null;
  externalUid?: string | null;
  evidence?: string | null;
}

function instant(value: string, field: string): string {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new Error(`interview round: ${field} is not a date and time`);
  return at.toISOString();
}

function cleanPeople(people: RoundPerson[]): string {
  const cleaned = people.flatMap((p) => {
    const person: RoundPerson = {};
    if (p.name?.trim()) person.name = p.name.trim();
    if (p.email?.trim()) person.email = p.email.trim().toLowerCase();
    if (p.title?.trim()) person.title = p.title.trim();
    return person.name || person.email ? [person] : [];
  });
  return JSON.stringify(cleaned);
}

function text(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  return value.trim() || null;
}

/** Adds a round to an application. Throws when the gig has no application, or a time has no zone. */
export function insertInterviewRound(
  gigKey: string,
  fields: RoundFields & { type: RoundType; source: RoundSource },
  opts: DbOption & { now?: string } = {},
): StoredInterviewRound {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    if (!db.prepare("SELECT 1 FROM applications WHERE gig_key = ?").get(gigKey)) {
      throw new Error(`No application recorded for gig "${gigKey}"`);
    }
    const startsAt = fields.startsAt ? instant(fields.startsAt, "startsAt") : null;
    const timeZone = text(fields.timeZone) ?? null;
    if (startsAt && !timeZone) throw new Error("interview round: a time needs its time zone");
    const result = db.prepare(`INSERT INTO interview_rounds
      (gig_key, type, starts_at, ends_at, time_zone, people, link, outcome, notes, debriefed_at, external_uid, source, evidence, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      gigKey, fields.type, startsAt, startsAt && fields.endsAt ? instant(fields.endsAt, "endsAt") : null,
      startsAt ? timeZone : null, cleanPeople(fields.people ?? []), text(fields.link) ?? null, fields.outcome ?? null,
      text(fields.notes) ?? null, fields.debriefedAt ?? null, text(fields.externalUid) ?? null, fields.source,
      text(fields.evidence) ?? null, now, now,
    );
    return getInterviewRound(Number(result.lastInsertRowid), { db })!;
  });
}

/** Changes the given fields of a round. Throws for an unknown id, or a time left without a zone. */
export function updateInterviewRound(id: number, fields: RoundFields, opts: DbOption & { now?: string } = {}): StoredInterviewRound {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const current = getInterviewRound(id, { db });
    if (!current) throw new Error(`No interview round with id ${id}`);
    const startsAt = fields.startsAt === undefined ? current.startsAt : fields.startsAt ? instant(fields.startsAt, "startsAt") : null;
    const timeZone = fields.timeZone === undefined ? current.timeZone : text(fields.timeZone) ?? null;
    if (startsAt && !timeZone) throw new Error("interview round: a time needs its time zone");
    const endsAt = fields.endsAt === undefined ? current.endsAt : fields.endsAt ? instant(fields.endsAt, "endsAt") : null;
    const pick = <T>(value: T | undefined, stored: T): T => (value === undefined ? stored : value);
    db.prepare(`UPDATE interview_rounds SET type = ?, starts_at = ?, ends_at = ?, time_zone = ?, people = ?, link = ?,
      outcome = ?, notes = ?, debriefed_at = ?, external_uid = ?, evidence = ?, updated_at = ? WHERE id = ?`).run(
      fields.type ?? current.type, startsAt, startsAt ? endsAt : null, startsAt ? timeZone : null,
      fields.people === undefined ? JSON.stringify(current.people) : cleanPeople(fields.people),
      pick(text(fields.link), current.link), pick(fields.outcome, current.outcome), pick(text(fields.notes), current.notes),
      pick(fields.debriefedAt, current.debriefedAt), pick(text(fields.externalUid), current.externalUid),
      pick(text(fields.evidence), current.evidence), now, id,
    );
    return getInterviewRound(id, { db })!;
  });
}

function questionsFor(db: NonNullable<DbOption["db"]>, roundIds: number[]): Map<number, RoundQuestion[]> {
  const byRound = new Map<number, RoundQuestion[]>();
  if (roundIds.length === 0) return byRound;
  const rows = db.prepare(`SELECT id, round_id, question, answer, answer_topic FROM interview_round_questions
    WHERE round_id IN (${roundIds.map(() => "?").join(",")}) ORDER BY id`).all(...roundIds) as unknown as QuestionRow[];
  for (const row of rows) {
    const list = byRound.get(row.round_id) ?? [];
    list.push(toQuestion(row));
    byRound.set(row.round_id, list);
  }
  return byRound;
}

export function getInterviewRound(id: number, opts: DbOption = {}): StoredInterviewRound | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT * FROM interview_rounds WHERE id = ?").get(id) as RoundRow | undefined;
  return row ? toRound(row, questionsFor(db, [row.id]).get(row.id) ?? []) : undefined;
}

/** The round an invite with this UID created for the gig, if any. */
export function findInterviewRoundByUid(gigKey: string, externalUid: string, opts: DbOption = {}): StoredInterviewRound | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT id FROM interview_rounds WHERE gig_key = ? AND external_uid = ?").get(gigKey, externalUid) as { id: number } | undefined;
  return row ? getInterviewRound(row.id, { db }) : undefined;
}

/**
 * Rounds in the order they happen: scheduled ones by start time, then the
 * ones with no time yet in the order they were added. All gigs when no
 * `gigKey` is given.
 */
export function listInterviewRounds(filter: { gigKey?: string } = {}, opts: DbOption = {}): StoredInterviewRound[] {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`SELECT * FROM interview_rounds WHERE (? IS NULL OR gig_key = ?)
    ORDER BY gig_key, starts_at IS NULL, starts_at, id`).all(filter.gigKey ?? null, filter.gigKey ?? null) as unknown as RoundRow[];
  const questions = questionsFor(db, rows.map((row) => row.id));
  return rows.map((row) => toRound(row, questions.get(row.id) ?? []));
}

/**
 * Records one question asked in a round. The same question (ignoring case
 * and spacing) recorded again updates the stored one instead of adding a
 * second; an answer given later fills in the one recorded without.
 */
export function saveRoundQuestion(
  roundId: number,
  input: { question: string; answer?: string | null; answerTopic?: string | null },
  opts: DbOption & { now?: string } = {},
): RoundQuestion {
  const db = opts.db ?? getDb();
  const question = input.question.trim().replace(/\s+/g, " ");
  if (!question) throw new Error("interview round: a question cannot be blank");
  const answer = input.answer?.trim() || null;
  return withTransaction(db, () => {
    const existing = (db.prepare("SELECT id, round_id, question, answer, answer_topic FROM interview_round_questions WHERE round_id = ? ORDER BY id")
      .all(roundId) as unknown as QuestionRow[]).find((row) => row.question.toLowerCase() === question.toLowerCase());
    let id: number;
    if (existing) {
      id = existing.id;
      if (answer) {
        db.prepare("UPDATE interview_round_questions SET answer = ?, answer_topic = ? WHERE id = ?")
          .run(answer, input.answerTopic ?? existing.answer_topic, id);
      }
    } else {
      id = Number(db.prepare(`INSERT INTO interview_round_questions (round_id, question, answer, answer_topic, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(roundId, question, answer, answer ? input.answerTopic ?? null : null, opts.now ?? new Date().toISOString()).lastInsertRowid);
    }
    return toQuestion(db.prepare("SELECT id, round_id, question, answer, answer_topic FROM interview_round_questions WHERE id = ?").get(id) as unknown as QuestionRow);
  });
}

/** Stores a round's prep packet, replacing the one it had. */
export function saveRoundPrep(id: number, prep: unknown, opts: DbOption & { now?: string } = {}): void {
  const db = opts.db ?? getDb();
  const changed = db.prepare("UPDATE interview_rounds SET prep = ?, prep_generated_at = ? WHERE id = ?")
    .run(JSON.stringify(prep), opts.now ?? new Date().toISOString(), id).changes;
  if (!changed) throw new Error(`No interview round with id ${id}`);
}

/** Removes a round the owner added by mistake, with its questions. Answers already saved to answer memory stay. */
export function deleteInterviewRound(id: number, opts: DbOption = {}): boolean {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    db.prepare("DELETE FROM interview_round_questions WHERE round_id = ?").run(id);
    return db.prepare("DELETE FROM interview_rounds WHERE id = ?").run(id).changes > 0;
  });
}
