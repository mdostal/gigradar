// The log of mail gigradar moved out of an inbox (#295): one row per
// message, with the id the mailbox knows it by, where it went, and what an
// undo needs to bring it back. It holds no mail text.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

/**
 * - `moved`: labelled and out of the inbox.
 * - `undone`: moved, then put back from the dashboard. Never moved again.
 * - `would-move`: a dry run listed it; nothing in the mailbox changed.
 * - `failed`: the move was refused; `detail` says why. Retried a few times.
 * - `kept`: left alone for good: the same message as an earlier move that
 *   is back in the inbox (an IMAP message gets a new id when it returns),
 *   or one that is gone, renumbered, or has no Message-ID to find it by.
 */
export type MailMoveState = "moved" | "undone" | "would-move" | "failed" | "kept";

/** A message that failed this many times is left alone. */
export const MAX_MOVE_ATTEMPTS = 5;

export interface MailMove {
  id: number;
  sourceId: string;
  mailbox: string;
  messageId: string;
  threadId: string;
  gigKey: string | null;
  label: string;
  state: MailMoveState;
  locator: string | null;
  detail: string | null;
  attempts: number;
  recordedAt: string;
  movedAt: string | null;
  undoneAt: string | null;
}

interface Row {
  id: number; source_id: string; mailbox: string; message_id: string; thread_id: string; gig_key: string | null;
  label: string; state: string; locator: string | null; detail: string | null; attempts: number;
  recorded_at: string; moved_at: string | null; undone_at: string | null;
}

const COLUMNS = "id, source_id, mailbox, message_id, thread_id, gig_key, label, state, locator, detail, attempts, recorded_at, moved_at, undone_at";

function toMove(row: Row): MailMove {
  return {
    id: row.id, sourceId: row.source_id, mailbox: row.mailbox, messageId: row.message_id, threadId: row.thread_id,
    gigKey: row.gig_key, label: row.label, state: row.state as MailMoveState, locator: row.locator, detail: row.detail,
    attempts: row.attempts, recordedAt: row.recorded_at, movedAt: row.moved_at, undoneAt: row.undone_at,
  };
}

export interface ReceiptCandidate {
  mailbox: string;
  messageId: string;
  threadId: string;
  gigKey: string;
  receivedAt: number;
}

/**
 * The messages of one mailbox that may be filed now: classified as a
 * receipt when they were read, matched to a gig that has an application on
 * file, and not already moved, put back, or given up on. Oldest first.
 */
export function listReceiptCandidates(mailbox: string, opts: DbOption & { limit?: number } = {}): ReceiptCandidate[] {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT f.mailbox, f.message_id, f.thread_id, f.gig_key, f.received_at
    FROM inbox_followups f
    JOIN applications a ON a.gig_key = f.gig_key
    LEFT JOIN mail_moves m ON m.mailbox = f.mailbox AND m.message_id = f.message_id
    WHERE f.mailbox = ? AND f.receipt = 1 AND f.kind = 'confirmation' AND f.mail_outcome = 'confirmation'
      AND (m.id IS NULL OR m.state = 'would-move' OR (m.state = 'failed' AND m.attempts < ?))
    ORDER BY f.received_at, f.message_id
    LIMIT ?
  `).all(mailbox, MAX_MOVE_ATTEMPTS, opts.limit ?? 50) as { mailbox: string; message_id: string; thread_id: string; gig_key: string; received_at: number }[];
  return rows.map((row) => ({ mailbox: row.mailbox, messageId: row.message_id, threadId: row.thread_id, gigKey: row.gig_key, receivedAt: row.received_at }));
}

export interface MailMoveRecord {
  sourceId: string;
  candidate: ReceiptCandidate;
  label: string;
  state: Exclude<MailMoveState, "undone">;
  locator?: string | null;
  detail?: string | null;
  /** A failure of this one message counts towards `MAX_MOVE_ATTEMPTS`; a mailbox-wide one does not. */
  countAttempt?: boolean;
  at?: string;
}

/** Writes the outcome of one filing attempt. A row that was put back (`undone`) or `kept` is never overwritten. */
export function recordMailMove(record: MailMoveRecord, opts: DbOption = {}): void {
  const at = record.at ?? new Date().toISOString();
  const { candidate } = record;
  (opts.db ?? getDb()).prepare(`
    INSERT INTO mail_moves (source_id, mailbox, message_id, thread_id, gig_key, label, state, locator, detail, attempts, recorded_at, moved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(mailbox, message_id) DO UPDATE SET
      source_id = excluded.source_id, gig_key = excluded.gig_key, label = excluded.label, state = excluded.state,
      locator = excluded.locator, detail = excluded.detail, attempts = mail_moves.attempts + excluded.attempts,
      recorded_at = excluded.recorded_at, moved_at = excluded.moved_at
    WHERE mail_moves.state IN ('would-move', 'failed')
  `).run(
    record.sourceId, candidate.mailbox, candidate.messageId, candidate.threadId, candidate.gigKey, record.label, record.state,
    record.locator ?? null, record.detail ?? null, Number(record.state === "failed" && record.countAttempt === true),
    at, record.state === "moved" ? at : null,
  );
}

/** True when a message with this locator (an IMAP Message-ID) was already moved out of this mailbox, whether or not it is back. */
export function wasMovedBefore(mailbox: string, locator: string, opts: DbOption = {}): boolean {
  return (opts.db ?? getDb()).prepare(
    "SELECT 1 FROM mail_moves WHERE mailbox = ? AND locator = ? AND state IN ('moved', 'undone') LIMIT 1",
  ).get(mailbox, locator) !== undefined;
}

export function getMailMove(id: number, opts: DbOption = {}): MailMove | undefined {
  const row = (opts.db ?? getDb()).prepare(`SELECT ${COLUMNS} FROM mail_moves WHERE id = ?`).get(id) as Row | undefined;
  return row ? toMove(row) : undefined;
}

/** Marks a move as put back. False when the row is not (or no longer) in state `moved`. */
export function markMailMoveUndone(id: number, opts: DbOption & { at?: string } = {}): boolean {
  return (opts.db ?? getDb()).prepare(
    "UPDATE mail_moves SET state = 'undone', undone_at = ?, detail = NULL WHERE id = ? AND state = 'moved'",
  ).run(opts.at ?? new Date().toISOString(), id).changes > 0;
}

/** Records why an undo did not work; the row stays `moved` so it can be tried again. */
export function noteMailMoveProblem(id: number, detail: string, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("UPDATE mail_moves SET detail = ? WHERE id = ?").run(detail, id);
}

export interface ListedMailMove extends MailMove {
  /** The application the message belongs to, when the gig is still stored. */
  title: string | null;
  company: string | null;
  /** When the mailbox received the message, epoch ms. */
  receivedAt: number | null;
}

/** The move log, newest first. `kept` rows are bookkeeping and are not listed. */
export function listMailMoves(opts: DbOption & { states?: readonly MailMoveState[]; limit?: number } = {}): ListedMailMove[] {
  const states = opts.states ?? ["moved", "undone", "would-move", "failed"];
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT ${COLUMNS.split(", ").map((c) => `m.${c}`).join(", ")}, g.title AS title, g.company AS company, f.received_at AS received_at
    FROM mail_moves m
    LEFT JOIN gigs g ON g.key = m.gig_key
    LEFT JOIN inbox_followups f ON f.mailbox = m.mailbox AND f.message_id = m.message_id
    WHERE m.state IN (${states.map(() => "?").join(", ")})
    ORDER BY m.recorded_at DESC, m.id DESC
    LIMIT ?
  `).all(...states, opts.limit ?? 200) as unknown as (Row & { title: string | null; company: string | null; received_at: number | null })[];
  return rows.map((row) => ({ ...toMove(row), title: row.title, company: row.company, receivedAt: row.received_at }));
}
