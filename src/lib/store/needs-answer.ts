// Persistence for the needs-answer inbox (PANT-1838, store half): required
// form questions nobody has a confirmed answer for, kept verbatim for the
// person. One row per question (needs_answer), linked to every posting
// that asked it (needs_answer_gigs). Saving the answer itself is answer
// memory's job (answers.ts / src/lib/apply/answer-memory.ts); this store
// only records which topic resolved the item.
import type { DatabaseSync } from "node:sqlite";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { foldText, keyTokens } from "./text-key.js";
import type { NeedsAnswerScope, NeedsAnswerStatus, StoredNeedsAnswer } from "./types.js";

interface NeedsAnswerRow {
  id: number;
  question_key: string;
  scope: NeedsAnswerScope;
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

/** Whether a field kind picks from options ("choice") or takes typed text ("text"). */
function kindClass(kind: string | undefined): "choice" | "text" {
  return /select|radio|check|drop|choice|bool|combo|toggle|option/i.test(kind ?? "") ? "choice" : "text";
}

function normalize(text: string): string {
  return keyTokens(foldText(text).replace(/[([]\s*(required|optional)\s*[)\]]/g, " ")).join(" ");
}

export interface NeedsAnswerKeyOptions {
  /** The form field kind; only its class (choice vs free text) enters the key. */
  kind?: string;
  /** The choices offered. For a choice question the sorted set is part of the key. */
  options?: string[] | null;
  /** Default "global". "posting" keys the question on `gigKey` as well. */
  scope?: NeedsAnswerScope;
  /** Required for scope "posting". */
  gigKey?: string;
}

/**
 * The key two askings of the same question share, or "" for a question
 * with no words in it. Built from:
 *
 * - the kind class: a choice question and a free-text one are different
 *   items even with the same wording (the answers are not interchangeable);
 * - the question: lower case, required/optional markers dropped,
 *   punctuation and spacing collapsed. Words in any script are kept, and
 *   so are the symbols inside a word ("C++" and "C#" are two questions).
 *   Wording is otherwise untouched: one answer is never assumed to cover a
 *   differently worded question;
 * - for a choice question, the sorted option set (the same question with
 *   different choices needs its own answer);
 * - for scope "posting", the gig key, so a prompt whose answer is specific
 *   to the posting is not shared across postings.
 */
export function needsAnswerKey(question: string, opts: NeedsAnswerKeyOptions = {}): string {
  const text = normalize(question);
  if (!text) return "";
  const cls = kindClass(opts.kind);
  const parts: string[] = [cls, text];
  if (cls === "choice") {
    const options = [...new Set((opts.options ?? []).map(normalize).filter(Boolean))].sort();
    if (options.length > 0) parts.push(options.join(";"));
  }
  if (opts.scope === "posting") {
    if (!opts.gigKey) throw new Error("gigradar store: a posting-scoped needs-answer key needs the gig key");
    parts.push(`gig:${opts.gigKey}`);
  }
  return parts.join("|");
}

function load(db: DatabaseSync, rows: NeedsAnswerRow[]): StoredNeedsAnswer[] {
  const links = db.prepare("SELECT gig_key, platform FROM needs_answer_gigs WHERE needs_answer_id = ? ORDER BY gig_key, platform");
  return rows.map((row) => ({
    id: row.id,
    questionKey: row.question_key,
    scope: row.scope,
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

function requireItem(db: DatabaseSync, id: number): StoredNeedsAnswer {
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
  /**
   * "global" (default): one answer serves every posting that asks, so the
   * same question from another posting joins this item. "posting": the
   * answer is specific to the posting ("Why do you want to work here?"),
   * so another posting asking the same thing gets its own item.
   */
  scope?: NeedsAnswerScope;
}

/**
 * Records that a posting is waiting on a question. The same question (by
 * needsAnswerKey(): wording, choice vs free text, option set, and the gig
 * for scope "posting") links the posting to the existing item instead of
 * adding one; the first wording seen is the one kept.
 *
 * Raising a question whose item is already `answered` REOPENS it (status
 * `open`, `reopened: true`): a lane only raises a question it could not
 * fill, so the saved answer evidently did not fit this form, and the
 * posting must not be requeued on the strength of it. The topic that
 * answered it before stays on the item for reference. A `dismissed` item
 * stays dismissed. In both cases the posting is linked.
 */
export function raiseNeedsAnswer(
  input: RaiseNeedsAnswerInput,
  opts: NowOption = {},
): { item: StoredNeedsAnswer; created: boolean; reopened: boolean } {
  const db = opts.db ?? getDb();
  const scope = input.scope ?? "global";
  const key = needsAnswerKey(input.question, { kind: input.kind, options: input.options, scope, gigKey: input.gigKey });
  if (!key) throw new Error("gigradar store: a needs-answer item needs a question");
  return withTransaction(db, () => {
    let row = db.prepare("SELECT id FROM needs_answer WHERE question_key = ?").get(key) as { id: number } | undefined;
    const created = !row;
    if (!row) {
      const result = db
        .prepare("INSERT INTO needs_answer (question_key, scope, question, kind, options, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)")
        .run(key, scope, input.question, input.kind, input.options?.length ? JSON.stringify(input.options) : null, iso(opts.now));
      row = { id: Number(result.lastInsertRowid) };
    }
    db.prepare("INSERT OR IGNORE INTO needs_answer_gigs (needs_answer_id, gig_key, platform) VALUES (?, ?, ?)").run(
      row.id,
      input.gigKey,
      input.platform,
    );
    const reopened =
      !created && Number(db.prepare("UPDATE needs_answer SET status = 'open' WHERE id = ? AND status = 'answered'").run(row.id).changes) === 1;
    return { item: requireItem(db, row.id), created, reopened };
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
 * postings that were waiting on it. It does not touch the apply queue:
 * call requeueAnswered(id) next to put back the items this unblocked.
 * Calling it again (or on a dismissed item) records the new topic and
 * returns the same postings.
 */
export function resolveNeedsAnswer(
  id: number,
  input: { answerTopic: string },
  opts: NowOption = {},
): { item: StoredNeedsAnswer; gigKeys: string[]; gigs: { gigKey: string; platform: string }[] } {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    requireItem(db, id);
    db.prepare("UPDATE needs_answer SET status = 'answered', answer_topic = ?, answered_at = ? WHERE id = ?").run(
      input.answerTopic,
      iso(opts.now),
      id,
    );
    const item = requireItem(db, id);
    return { item, gigKeys: [...new Set(item.gigs.map((g) => g.gigKey))], gigs: item.gigs };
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
