// Corpus source registry (PANT-2018): layer 1 of the career knowledge graph.
//
// One row per source a crawl has seen: a corpus file, a LinkedIn export
// file, a crawled page or feed item, an owner rule file, a git repository.
// Each row keeps the content hash, the file's modified time, what the last
// run made of it (ingested, cached, partial, failed, skipped) and why it
// failed, so `get_corpus_status` can show what was read and what was not,
// and a re-run can be seen to be incremental (unchanged hashes are cache
// hits, never a second model call).
//
// This module owns its table and creates it on first use, like
// career-graph.ts. The rows are the owner's data and live only in the
// owner's database.
import type { DatabaseSync } from "node:sqlite";

import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const CORPUS_SOURCE_KINDS = ["document", "linkedin", "site", "feed", "rule", "repo"] as const;
export type CorpusSourceKind = (typeof CORPUS_SOURCE_KINDS)[number];

/**
 * - `ingested`: read and extracted this run.
 * - `cached`: unchanged since an earlier run; its saved extraction was reused.
 * - `partial`: the deterministic pass kept claims but the model pass failed (see `reason`).
 * - `failed`: nothing could be taken from it (see `reason`).
 * - `skipped`: seen, holds nothing to extract (a sitemap, an empty page).
 */
export const CORPUS_SOURCE_STATUSES = ["ingested", "cached", "partial", "failed", "skipped"] as const;
export type CorpusSourceStatus = (typeof CORPUS_SOURCE_STATUSES)[number];

export interface CorpusSource {
  source: string;
  kind: CorpusSourceKind;
  status: CorpusSourceStatus;
  contentHash: string | null;
  modifiedAt: string | null;
  claims: number;
  reason: string | null;
  lastSeenAt: string;
}

export type CorpusSourceInput = Omit<CorpusSource, "lastSeenAt" | "contentHash" | "modifiedAt" | "reason" | "claims"> &
  Partial<Pick<CorpusSource, "contentHash" | "modifiedAt" | "reason" | "claims">>;

const SCHEMA = `CREATE TABLE IF NOT EXISTS corpus_sources (
  source        TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  status        TEXT NOT NULL,
  content_hash  TEXT,
  modified_at   TEXT,
  claims        INTEGER NOT NULL DEFAULT 0,
  reason        TEXT,
  last_seen_at  TEXT NOT NULL
)`;

const ready = new WeakSet<DatabaseSync>();

/** Creates the corpus_sources table on this connection if it is not there yet. Idempotent. */
export function ensureCorpusSourceSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  db.prepare(SCHEMA).run();
  ready.add(db);
}

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  ensureCorpusSourceSchema(db);
  return db;
}

type Row = { source: string; kind: CorpusSourceKind; status: CorpusSourceStatus; content_hash: string | null; modified_at: string | null; claims: number; reason: string | null; last_seen_at: string };

const fromRow = (row: Row): CorpusSource => ({
  source: row.source,
  kind: row.kind,
  status: row.status,
  contentHash: row.content_hash,
  modifiedAt: row.modified_at,
  claims: row.claims,
  reason: row.reason,
  lastSeenAt: row.last_seen_at,
});

/** Records what this run made of each source. A source seen again replaces its row. */
export function recordCorpusSources(sources: readonly CorpusSourceInput[], opts: DbOption & { now?: string } = {}): void {
  if (!sources.length) return;
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const statement = db.prepare(
    `INSERT INTO corpus_sources (source, kind, status, content_hash, modified_at, claims, reason, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source) DO UPDATE SET
       kind = excluded.kind, status = excluded.status, content_hash = excluded.content_hash,
       modified_at = excluded.modified_at, claims = excluded.claims, reason = excluded.reason,
       last_seen_at = excluded.last_seen_at`,
  );
  withTransaction(db, () => {
    for (const s of sources) {
      statement.run(s.source, s.kind, s.status, s.contentHash ?? null, s.modifiedAt ?? null, s.claims ?? 0, s.reason ?? null, now);
    }
  });
}

export function listCorpusSources(filter: { kind?: CorpusSourceKind; status?: CorpusSourceStatus } = {}, opts: DbOption = {}): CorpusSource[] {
  const db = open(opts);
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  return (db.prepare(`SELECT * FROM corpus_sources${where} ORDER BY kind, source`).all(...params) as unknown as Row[]).map(fromRow);
}

/** Counts by kind and by status, the last time anything was seen, and every source that did not ingest cleanly with its reason. */
export function corpusSourceSummary(opts: DbOption = {}) {
  const rows = listCorpusSources({}, opts);
  const byKind: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  let lastSeenAt: string | null = null;
  for (const row of rows) {
    byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    if (!lastSeenAt || row.lastSeenAt > lastSeenAt) lastSeenAt = row.lastSeenAt;
  }
  return {
    total: rows.length,
    byKind,
    byStatus,
    claims: rows.reduce((sum, row) => sum + row.claims, 0),
    lastSeenAt,
    problems: rows.filter((row) => row.status === "failed" || row.status === "partial").map(({ source, kind, status, reason }) => ({ source, kind, status, reason })),
  };
}
