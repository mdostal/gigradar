// so-07: the log of where Sosia's answer differed from GigRadar's own
// (`sosia_differences`, schema.ts). Only ever appended to.
import type { SosiaAnswer, SosiaDifference } from "../sosia/compare.js";
import type { KnowledgeStatus } from "../career-graph/query.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export interface StoredSosiaDifference extends SosiaDifference {
  gigKey: string;
  askedAt: string;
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
