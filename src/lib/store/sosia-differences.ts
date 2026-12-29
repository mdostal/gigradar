// so-07: the log of where Sosia's answer differed from GigRadar's own
// (`sosia_differences`, schema.ts), and of every time it was asked
// (`sosia_asks`, PANT-3929). Only ever appended to.
import type { SosiaAnswer, SosiaComparison, SosiaDifference } from "../sosia/compare.js";
import type { KnowledgeStatus } from "../career-graph/query.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export interface StoredSosiaDifference extends SosiaDifference {
  gigKey: string;
  askedAt: string;
}

export interface StoredSosiaAsk {
  gigKey: string;
  /** Questions put to Sosia. */
  asked: number;
  /** Of those, how many it answered. Fewer than `asked` means it was down or failing. */
  answered: number;
  differences: number;
  reason?: string;
  askedAt: string;
}

/** Records one comparison: how many questions were answered and, in `sosia_differences`, where the answers differed. */
export function recordSosiaComparison(
  gigKey: string,
  requirements: number,
  comparison: SosiaComparison,
  opts: DbOption & { now?: Date } = {},
): void {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date();
  const answered = comparison.status === "asked" ? comparison.asked : 0;
  const differences = comparison.status === "asked" ? comparison.differences : [];
  const reason = comparison.reason;
  withTransaction(db, () => {
    db.prepare("INSERT INTO sosia_asks (gig_key, asked, answered, differences, reason, asked_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(gigKey, requirements, answered, differences.length, reason ?? null, now.toISOString());
    recordSosiaDifferences(gigKey, differences, { db, now });
  });
}

/** Newest first. `since` (ISO) keeps only those asked at or after it. */
export function listSosiaAsks(opts: DbOption & { since?: string } = {}): StoredSosiaAsk[] {
  const db = opts.db ?? getDb();
  const rows = db.prepare("SELECT * FROM sosia_asks WHERE asked_at >= ? ORDER BY asked_at DESC, id DESC").all(opts.since ?? "") as Array<{
    gig_key: string; asked: number; answered: number; differences: number; reason: string | null; asked_at: string;
  }>;
  return rows.map((row) => ({
    gigKey: row.gig_key,
    asked: row.asked,
    answered: row.answered,
    differences: row.differences,
    ...(row.reason ? { reason: row.reason } : {}),
    askedAt: row.asked_at,
  }));
}

export function recordSosiaDifferences(gigKey: string, differences: readonly SosiaDifference[], opts: DbOption & { now?: Date } = {}): void {
  if (!differences.length) return;
  const db = opts.db ?? getDb();
  const askedAt = (opts.now ?? new Date()).toISOString();
  const insert = db.prepare(
    "INSERT INTO sosia_differences (gig_key, requirement, gigradar, sosia, sosia_link, matters, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  withTransaction(db, () => {
    for (const d of differences) insert.run(gigKey, d.requirement, d.gigradar, d.sosia, d.link ?? null, d.matters ? 1 : 0, askedAt);
  });
}

/** Newest first. `since` (ISO) keeps only those asked at or after it. */
export function listSosiaDifferences(opts: DbOption & { since?: string; mattersOnly?: boolean } = {}): StoredSosiaDifference[] {
  const db = opts.db ?? getDb();
  const rows = db.prepare(
    `SELECT * FROM sosia_differences WHERE asked_at >= ? ${opts.mattersOnly ? "AND matters = 1" : ""} ORDER BY asked_at DESC, id DESC`,
  ).all(opts.since ?? "") as Array<{ gig_key: string; requirement: string; gigradar: string; sosia: string; sosia_link: string | null; matters: number; asked_at: string }>;
  return rows.map((row) => ({
    gigKey: row.gig_key,
    requirement: row.requirement,
    gigradar: row.gigradar as KnowledgeStatus,
    sosia: row.sosia as SosiaAnswer,
    ...(row.sosia_link ? { link: row.sosia_link } : {}),
    matters: row.matters === 1,
    askedAt: row.asked_at,
  }));
}
