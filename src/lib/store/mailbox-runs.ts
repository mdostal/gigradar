// One row per read of a connected mailbox (#294): the mailbox's health.
// The address the provider reported and a src/lib-authored error message
// only: never mail text, never a config value.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { Gig } from "../types.js";

export type MailboxRunOutcome = "ok" | "needs-sign-in" | "failed";

export interface StoredMailboxRun {
  id: number;
  sourceId: string;
  /** The address the provider reported, lower-cased; null when the read never got that far. */
  mailbox: string | null;
  ranAt: string;
  outcome: MailboxRunOutcome;
  error: string | null;
}

interface Row {
  id: number;
  source_id: string;
  mailbox: string | null;
  ran_at: string;
  outcome: string;
  error: string | null;
}

function toRun(row: Row): StoredMailboxRun {
  return { id: row.id, sourceId: row.source_id, mailbox: row.mailbox, ranAt: row.ran_at, outcome: row.outcome as MailboxRunOutcome, error: row.error };
}

export function recordMailboxRun(
  run: { sourceId: string; outcome: MailboxRunOutcome; mailbox?: string | null; error?: string; ranAt?: string },
  opts: DbOption = {},
): void {
  (opts.db ?? getDb()).prepare("INSERT INTO mailbox_runs (source_id, mailbox, ran_at, outcome, error) VALUES (?, ?, ?, ?, ?)").run(
    run.sourceId,
    run.mailbox?.toLowerCase() ?? null,
    new Date(run.ranAt ?? Date.now()).toISOString(),
    run.outcome,
    run.error?.slice(0, 500) ?? null,
  );
}

export interface MailboxHealth {
  sourceId: string;
  last: StoredMailboxRun;
  lastOk: StoredMailboxRun | null;
}

/** The most recent read of each mailbox source, and the most recent one that worked. */
export function latestMailboxRuns(opts: DbOption = {}): MailboxHealth[] {
  const db = opts.db ?? getDb();
  const last = db.prepare("SELECT * FROM mailbox_runs WHERE id IN (SELECT MAX(id) FROM mailbox_runs GROUP BY source_id) ORDER BY source_id").all() as unknown as Row[];
  const lastOk = db.prepare("SELECT * FROM mailbox_runs WHERE id IN (SELECT MAX(id) FROM mailbox_runs WHERE outcome = 'ok' GROUP BY source_id)").all() as unknown as Row[];
  const okById = new Map(lastOk.map((r) => [r.source_id, toRun(r)]));
  return last.map((r) => ({ sourceId: r.source_id, last: toRun(r), lastOk: okById.get(r.source_id) ?? null }));
}

/** The ids of `mailbox`'s messages read at or after `sinceIso` (#454). */
export function seenMessageIdsSince(mailbox: string, sinceIso: string, opts: DbOption = {}): Set<string> {
  const rows = (opts.db ?? getDb()).prepare("SELECT message_id FROM mailbox_seen_ids WHERE mailbox = ? AND seen_at >= ?").all(mailbox, sinceIso) as { message_id: string }[];
  return new Set(rows.map((row) => row.message_id));
}

/** Records that `ids` were read from `mailbox` at `seenAt`, and forgets reads older than 60 days. */
export function markMessagesSeen(mailbox: string, ids: string[], seenAt: string, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  const upsert = db.prepare("INSERT INTO mailbox_seen_ids (mailbox, message_id, seen_at) VALUES (?, ?, ?) ON CONFLICT (mailbox, message_id) DO UPDATE SET seen_at = excluded.seen_at");
  for (const id of ids) upsert.run(mailbox, id, seenAt);
  db.prepare("DELETE FROM mailbox_seen_ids WHERE mailbox = ? AND seen_at < ?").run(mailbox, new Date(Date.parse(seenAt) - 60 * 86_400_000).toISOString());
}

export type MailPass = "followups" | "digest";

export interface MailboxCursor {
  /** When the last complete pass started: mail up to then has been read. */
  readThrough: string;
  /** When the whole history was read; null while some of it may be unread. */
  historyReadAt: string | null;
}

export function getMailboxCursor(account: string, pass: MailPass, opts: DbOption = {}): MailboxCursor | undefined {
  const row = (opts.db ?? getDb()).prepare("SELECT read_through, history_read_at FROM mailbox_cursors WHERE account = ? AND pass = ?")
    .get(account, pass) as { read_through: string; history_read_at: string | null } | undefined;
  return row && { readThrough: row.read_through, historyReadAt: row.history_read_at };
}

/** Records a complete pass. An omitted `historyReadAt` keeps the stored one; null clears it. */
export function saveMailboxCursor(
  account: string, pass: MailPass, cursor: { readThrough: string; historyReadAt?: string | null }, opts: DbOption = {},
): void {
  const history = cursor.historyReadAt === undefined ? getMailboxCursor(account, pass, opts)?.historyReadAt ?? null : cursor.historyReadAt;
  (opts.db ?? getDb()).prepare(`INSERT INTO mailbox_cursors (account, pass, read_through, history_read_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (account, pass) DO UPDATE SET read_through = excluded.read_through, history_read_at = excluded.history_read_at`)
    .run(account, pass, cursor.readThrough, history);
}

const DAY_MS = 86_400_000;
/** The shortest and longest window a recurring Gmail pass asks for. */
const MIN_WINDOW_DAYS = 3;
export const MAX_WINDOW_DAYS = 30;

/**
 * How many days back a recurring pass reads: since the last complete pass
 * plus a day of overlap, at least 3 and at most 30. An account never read
 * before gets the shortest window.
 */
export function mailWindowDays(cursor: Pick<MailboxCursor, "readThrough"> | undefined, now: number): number {
  if (!cursor) return MIN_WINDOW_DAYS;
  const days = Math.ceil((now - Date.parse(cursor.readThrough)) / DAY_MS) + 1;
  return Math.min(MAX_WINDOW_DAYS, Math.max(MIN_WINDOW_DAYS, days));
}

/** The listings already found in a source's digest email; undefined when it has not been read. */
export function getDigestListings(sourceId: string, messageId: string, opts: DbOption = {}): Gig[] | undefined {
  const row = (opts.db ?? getDb()).prepare("SELECT gigs FROM digest_listings WHERE source_id = ? AND message_id = ?")
    .get(sourceId, messageId) as { gigs: string } | undefined;
  return row && (JSON.parse(row.gigs) as Gig[]);
}

/** Keeps the listings found in a digest email, and forgets emails read more than 60 days ago. */
export function saveDigestListings(sourceId: string, messageId: string, gigs: Gig[], readAt: string, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  db.prepare("INSERT OR REPLACE INTO digest_listings (source_id, message_id, gigs, read_at) VALUES (?, ?, ?, ?)")
    .run(sourceId, messageId, JSON.stringify(gigs), readAt);
  db.prepare("DELETE FROM digest_listings WHERE read_at < ?").run(new Date(Date.parse(readAt) - 60 * DAY_MS).toISOString());
}

/** Claims `localDay` for the scheduler's daily mail sweep. False when it was already claimed. */
export function claimMailSweepDay(localDay: string, opts: DbOption = {}): boolean {
  return Number((opts.db ?? getDb()).prepare("INSERT OR IGNORE INTO mail_sweep_days (local_day) VALUES (?)").run(localDay).changes) === 1;
}

/** How many applications were sent from each recorded address, most first. Applications with no recorded address are left out. Rows are copied into plain objects: node:sqlite rows have a null prototype, which React refuses to pass to Client Components. */
export function applicationsBySentFrom(opts: DbOption = {}): { address: string; applications: number }[] {
  return (opts.db ?? getDb()).prepare(
    "SELECT sent_from AS address, count(*) AS applications FROM applications WHERE sent_from IS NOT NULL GROUP BY sent_from ORDER BY applications DESC, sent_from",
  ).all().map((row) => ({ address: String(row.address), applications: Number(row.applications) }));
}
