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
