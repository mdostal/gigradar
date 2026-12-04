// Persistence for the needs-answer inbox (PANT-1838, store half): required
// form questions nobody has a confirmed answer for, kept verbatim for the
// person. One row per question (needs_answer), linked to every posting
// that asked it (needs_answer_gigs). Saving the answer itself is answer
// memory's job (answers.ts / src/lib/apply/answer-memory.ts); this store
// only records which topic resolved the item.
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { NeedsAnswerStatus, StoredNeedsAnswer } from "./types.js";

interface NeedsAnswerRow {
  id: number;
  question_key: string;
  question: string;
  kind: string;
  options: string | null;
  status: NeedsAnswerStatus;
  answer_topic: string | null;
  created_at: string;
  answered_at: string | null;
}

type NowOption = DbOption & { now?: string };

function iso(value: string | undefined): string {
  return (value === undefined ? new Date() : new Date(value)).toISOString();
}

/**
 * The key two askings of the same question share: lower case, required or
 * optional markers dropped, punctuation and extra spacing removed. Wording
 * is otherwise kept, so two questions that differ by a word stay separate
 * items (one answer is never assumed to cover another question).
 */
export function needsAnswerKey(question: string): string {
  return question
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[([]\s*(required|optional)\s*[)\]]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function load(db: NonNullable<DbOption["db"]>, rows: NeedsAnswerRow[]): StoredNeedsAnswer[] {
  const links = db.prepare("SELECT gig_key, platform FROM needs_answer_gigs WHERE needs_answer_id = ? ORDER BY gig_key, platform");
  return rows.map((row) => ({
    id: row.id,
    questionKey: row.question_key,
    question: row.question,
    kind: row.kind,
    options: row.options === null ? null : (JSON.parse(row.options) as string[]),
    status: row.status,
    answerTopic: row.answer_topic,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
    gigs: (links.all(row.id) as unknown as { gig_key: string; platform: string }[]).map((l) => ({ gigKey: l.gig_key, platform: l.platform })),
  }));
}

function requireItem(db: NonNullable<DbOption["db"]>, id: number): StoredNeedsAnswer {
  const row = db.prepare("SELECT * FROM needs_answer WHERE id = ?").get(id) as NeedsAnswerRow | undefined;
  if (!row) throw new Error(`gigradar store: no needs-answer item with id ${id}`);
  return load(db, [row])[0]!;
}

export interface RaiseNeedsAnswerInput {
  /** The question exactly as the form asks it. */
  question: string;
  /** The form field kind, e.g. "text", "select", "checkbox". */
  kind: string;
  options?: string[] | null;
  gigKey: string;
  platform: string;
}

/**
 * Records that a posting is waiting on a question. The same question (by
 * needsAnswerKey()) from another posting links that posting to the
 * existing item instead of adding one; the first wording seen is the one
 * kept. An item already answered or dismissed is not reopened, but the
 * posting is still linked, so the caller can see from `item.status` that
 * an answer exists.
 */
export function raiseNeedsAnswer(input: RaiseNeedsAnswerInput, opts: NowOption = {}): { item: StoredNeedsAnswer; created: boolean } {
  const db = opts.db ?? getDb();
  const key = needsAnswerKey(input.question);
  if (!key) throw new Error("gigradar store: a needs-answer item needs a question");
  return withTransaction(db, () => {
    let row = db.prepare("SELECT id FROM needs_answer WHERE question_key = ?").get(key) as { id: number } | undefined;
    const created = !row;
    if (!row) {
      const result = db
        .prepare("INSERT INTO needs_answer (question_key, question, kind, options, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)")
        .run(key, input.question, input.kind, input.options?.length ? JSON.stringify(input.options) : null, iso(opts.now));
      row = { id: Number(result.lastInsertRowid) };
    }
    db.prepare("INSERT OR IGNORE INTO needs_answer_gigs (needs_answer_id, gig_key, platform) VALUES (?, ?, ?)").run(
      row.id,
      input.gigKey,
      input.platform,
    );
    return { item: requireItem(db, row.id), created };
  });
}

/** Inbox items with the postings waiting on each, oldest first. */
export function listNeedsAnswer(filter: { status?: NeedsAnswerStatus } = {}, opts: DbOption = {}): StoredNeedsAnswer[] {
  const db = opts.db ?? getDb();
  const rows = (
    filter.status === undefined
      ? db.prepare("SELECT * FROM needs_answer ORDER BY created_at, id").all()
      : db.prepare("SELECT * FROM needs_answer WHERE status = ? ORDER BY created_at, id").all(filter.status)
  ) as unknown as NeedsAnswerRow[];
  return load(db, rows);
}

/**
 * Marks an item answered by the given answer-memory topic and returns the
 * gig keys that were waiting on it, for requeueParked(). Calling it again
 * (or on a dismissed item) records the new topic and returns the same gigs.
 */
export function resolveNeedsAnswer(
  id: number,
  input: { answerTopic: string },
  opts: NowOption = {},
): { item: StoredNeedsAnswer; gigKeys: string[] } {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    requireItem(db, id);
    db.prepare("UPDATE needs_answer SET status = 'answered', answer_topic = ?, answered_at = ? WHERE id = ?").run(
      input.answerTopic,
      iso(opts.now),
      id,
    );
    const item = requireItem(db, id);
    return { item, gigKeys: [...new Set(item.gigs.map((g) => g.gigKey))] };
  });
}

/** Marks an item as one the person will not answer. The item and its postings stay on record. */
export function dismissNeedsAnswer(id: number, opts: DbOption = {}): StoredNeedsAnswer {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    requireItem(db, id);
    db.prepare("UPDATE needs_answer SET status = 'dismissed' WHERE id = ?").run(id);
    return requireItem(db, id);
  });
}
