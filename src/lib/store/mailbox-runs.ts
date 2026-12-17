// One row per read of a connected mailbox (#294): the mailbox's health.
// The address the provider reported and a src/lib-authored error message
// only: never mail text, never a config value.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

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

/** When `sourceId`'s mailbox was last read without error; undefined when it never was. */
export function lastOkMailboxRunAt(sourceId: string, opts: DbOption = {}): string | undefined {
  const row = (opts.db ?? getDb()).prepare("SELECT ran_at FROM mailbox_runs WHERE source_id = ? AND outcome = 'ok' ORDER BY id DESC LIMIT 1").get(sourceId) as { ran_at: string } | undefined;
  return row?.ran_at;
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

/** Claims `localDay` for the scheduler's daily mail sweep. False when it was already claimed. */
export function claimMailSweepDay(localDay: string, opts: DbOption = {}): boolean {
  return Number((opts.db ?? getDb()).prepare("INSERT OR IGNORE INTO mail_sweep_days (local_day) VALUES (?)").run(localDay).changes) === 1;
}

/** How many applications were sent from each recorded address, most first. Applications with no recorded address are left out. */
export function applicationsBySentFrom(opts: DbOption = {}): { address: string; applications: number }[] {
  const rows = (opts.db ?? getDb()).prepare(
    "SELECT sent_from AS address, count(*) AS applications FROM applications WHERE sent_from IS NOT NULL GROUP BY sent_from ORDER BY applications DESC, sent_from",
  ).all() as unknown as { address: string; applications: number }[];
  // node:sqlite rows have a null prototype, which React refuses to pass to a client component.
  return rows.map(({ address, applications }) => ({ address, applications }));
}
