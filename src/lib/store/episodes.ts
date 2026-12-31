// Episodic memory (PANT-2180): raw episodes the scheduled intake brings in
// (a recorded meeting, an interview debrief email, a week of commits),
// a per-source sync cursor, and the consolidation queue: candidate career
// graph rows, stories, people and interactions read out of new episodes,
// staged as `proposed` until the owner approves, edits or dismisses each.
//
// Like career-interviews.ts, this module owns its tables and creates them on
// first use, and it is the only place that writes raw SQL against them. The
// intake adapters and the consolidation logic live in src/lib/episodes/.
//
// Everything here is the owner's personal data. It lives only in the
// owner's database (and, for the episode files, the owner's data dir).
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const EPISODE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS episodes (
     id               INTEGER PRIMARY KEY AUTOINCREMENT,
     source           TEXT NOT NULL,             -- 'circleback', 'mail', 'git', or an agent-named source
     external_id      TEXT NOT NULL,             -- the source's own id; (source, external_id) is the identity
     occurred_at      TEXT NOT NULL,
     title            TEXT NOT NULL,
     participants     TEXT NOT NULL DEFAULT '[]', -- JSON EpisodeParticipant[]
     body             TEXT NOT NULL,             -- markdown
     metadata         TEXT NOT NULL DEFAULT '{}', -- JSON, source-specific
     content_hash     TEXT NOT NULL,
     file_path        TEXT,                      -- the markdown copy in the owner's data dir, when written
     ingested_at      TEXT NOT NULL,
     updated_at       TEXT NOT NULL,
     consolidated_at  TEXT,                      -- null until consolidation read this version
     UNIQUE (source, external_id)
   )`,
  `CREATE INDEX IF NOT EXISTS episodes_pending ON episodes (consolidated_at)`,
  `CREATE TABLE IF NOT EXISTS episode_cursors (
     source      TEXT PRIMARY KEY,
     cursor      TEXT NOT NULL,
     updated_at  TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS consolidation_proposals (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     episode_id   INTEGER REFERENCES episodes(id) ON DELETE SET NULL,
     kind         TEXT NOT NULL,
     dedupe_key   TEXT NOT NULL,              -- the same candidate from a re-read episode is not staged twice
     label        TEXT NOT NULL,
     payload      TEXT NOT NULL,              -- JSON ConsolidationPayload
     provenance   TEXT NOT NULL,              -- JSON ConsolidationProvenance
     status       TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'dismissed')),
     result       TEXT,                       -- JSON: what approving wrote
     created_at   TEXT NOT NULL,
     decided_at   TEXT,
     UNIQUE (kind, dedupe_key)
   )`,
  `CREATE INDEX IF NOT EXISTS consolidation_proposals_status ON consolidation_proposals (status, id)`,
];

const ready = new WeakSet<DatabaseSync>();

/** Creates the episode tables on this connection if they are not there yet. Idempotent. */
export function ensureEpisodeSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  withTransaction(db, () => {
    for (const statement of EPISODE_SCHEMA_STATEMENTS) db.prepare(statement).run();
  });
  ready.add(db);
}

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  ensureEpisodeSchema(db);
  return db;
}

type WriteOpts = DbOption & { now?: string };

export interface EpisodeParticipant {
  name: string;
  email?: string | null;
  title?: string | null;
  company?: string | null;
  /** True for the owner themself (consolidation never proposes the owner as a contact). */
  owner?: boolean;
}

export interface EpisodeInput {
  source: string;
  externalId: string;
  occurredAt: string;
  title: string;
  participants?: EpisodeParticipant[];
  body: string;
  metadata?: Record<string, unknown>;
  filePath?: string | null;
}

export interface Episode {
  id: number;
  source: string;
  externalId: string;
  occurredAt: string;
  title: string;
  participants: EpisodeParticipant[];
  body: string;
  metadata: Record<string, unknown>;
  contentHash: string;
  filePath: string | null;
  ingestedAt: string;
  updatedAt: string;
  consolidatedAt: string | null;
}

type EpisodeRow = {
  id: number;
  source: string;
  external_id: string;
  occurred_at: string;
  title: string;
  participants: string;
  body: string;
  metadata: string;
  content_hash: string;
  file_path: string | null;
  ingested_at: string;
  updated_at: string;
  consolidated_at: string | null;
};

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

const toEpisode = (row: EpisodeRow): Episode => ({
  id: row.id,
  source: row.source,
  externalId: row.external_id,
  occurredAt: row.occurred_at,
  title: row.title,
  participants: parseJson<EpisodeParticipant[]>(row.participants, []),
  body: row.body,
  metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
  contentHash: row.content_hash,
  filePath: row.file_path,
  ingestedAt: row.ingested_at,
  updatedAt: row.updated_at,
  consolidatedAt: row.consolidated_at,
});

/** The hash that decides whether a re-synced episode changed: its title, time, participants, body and transcript evidence. */
export function episodeHash(input: Pick<EpisodeInput, "title" | "occurredAt" | "participants" | "body" | "metadata">): string {
  return createHash("sha256")
    .update(JSON.stringify([input.title, input.occurredAt, input.participants ?? [], input.body,
      ...(input.metadata?.transcript ? [input.metadata.transcript] : []),
      ...(input.metadata?.ownerAuthored === true ? [true] : [])]))
    .digest("hex");
}

export type EpisodeUpsertResult = { episode: Episode; status: "inserted" | "updated" | "unchanged" };

/**
 * Records an episode by (source, externalId). The same content again
 * changes nothing; changed content replaces the stored copy and puts the
 * episode back in the consolidation queue (consolidation stages only
 * candidates it has not staged before, so nothing is proposed twice).
 */
export function upsertEpisode(input: EpisodeInput, opts: WriteOpts = {}): EpisodeUpsertResult {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const source = input.source.trim();
  const externalId = input.externalId.trim();
  if (!source || !externalId) throw new Error("an episode needs a source and an externalId");
  const hash = episodeHash(input);
  return withTransaction(db, () => {
    const existing = db.prepare("SELECT * FROM episodes WHERE source = ? AND external_id = ?").get(source, externalId) as EpisodeRow | undefined;
    const participants = JSON.stringify(input.participants ?? []);
    const metadata = JSON.stringify(input.metadata ?? {});
    if (!existing) {
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO episodes (source, external_id, occurred_at, title, participants, body, metadata, content_hash, file_path, ingested_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(source, externalId, input.occurredAt, input.title, participants, input.body, metadata, hash, input.filePath ?? null, now, now);
      return { episode: getEpisode(Number(lastInsertRowid), { db })!, status: "inserted" };
    }
    if (existing.content_hash === hash) {
      if (input.filePath && input.filePath !== existing.file_path) db.prepare("UPDATE episodes SET file_path = ? WHERE id = ?").run(input.filePath, existing.id);
      return { episode: getEpisode(existing.id, { db })!, status: "unchanged" };
    }
    db.prepare(
      `UPDATE episodes SET occurred_at = ?, title = ?, participants = ?, body = ?, metadata = ?, content_hash = ?,
         file_path = COALESCE(?, file_path), updated_at = ?, consolidated_at = NULL WHERE id = ?`,
    ).run(input.occurredAt, input.title, participants, input.body, metadata, hash, input.filePath ?? null, now, existing.id);
    return { episode: getEpisode(existing.id, { db })!, status: "updated" };
  });
}

export function getEpisode(id: number, opts: DbOption = {}): Episode | null {
  const row = open(opts).prepare("SELECT * FROM episodes WHERE id = ?").get(id) as EpisodeRow | undefined;
  return row ? toEpisode(row) : null;
}

export function findEpisode(source: string, externalId: string, opts: DbOption = {}): Episode | null {
  const row = open(opts).prepare("SELECT * FROM episodes WHERE source = ? AND external_id = ?").get(source, externalId) as EpisodeRow | undefined;
  return row ? toEpisode(row) : null;
}

export interface EpisodeFilter {
  since?: string;
  through?: string;
  source?: string;
  /** Only episodes consolidation has not read since they last changed. */
  pending?: boolean;
  limit?: number;
}

/** Oldest first, so consolidation reads episodes in the order they happened. */
export function listEpisodes(filter: EpisodeFilter = {}, opts: DbOption = {}): Episode[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (filter.source) {
    where.push("source = ?");
    params.push(filter.source);
  }
  if (filter.since) {
    where.push("julianday(occurred_at) >= julianday(?)");
    params.push(filter.since);
  }
  if (filter.through) {
    where.push("julianday(occurred_at) <= julianday(?)");
    params.push(filter.through);
  }
  if (filter.pending) where.push("consolidated_at IS NULL");
  const sql = `SELECT * FROM episodes ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY occurred_at, id${filter.limit ? " LIMIT ?" : ""}`;
  if (filter.limit) params.push(filter.limit);
  return (open(opts).prepare(sql).all(...params) as EpisodeRow[]).map(toEpisode);
}

export function markEpisodeConsolidated(id: number, opts: WriteOpts = {}): void {
  open(opts).prepare("UPDATE episodes SET consolidated_at = ? WHERE id = ?").run(opts.now ?? new Date().toISOString(), id);
}

export function episodeStats(opts: DbOption = {}): { total: number; pending: number; bySource: Record<string, number> } {
  const db = open(opts);
  const rows = db.prepare("SELECT source, COUNT(*) AS n, SUM(consolidated_at IS NULL) AS pending FROM episodes GROUP BY source ORDER BY source").all() as Array<{ source: string; n: number; pending: number }>;
  return {
    total: rows.reduce((sum, row) => sum + row.n, 0),
    pending: rows.reduce((sum, row) => sum + Number(row.pending ?? 0), 0),
    bySource: Object.fromEntries(rows.map((row) => [row.source, row.n])),
  };
}

export function getEpisodeCursor(source: string, opts: DbOption = {}): string | null {
  const row = open(opts).prepare("SELECT cursor FROM episode_cursors WHERE source = ?").get(source) as { cursor: string } | undefined;
  return row?.cursor ?? null;
}

export function setEpisodeCursor(source: string, cursor: string, opts: WriteOpts = {}): void {
  open(opts)
    .prepare("INSERT INTO episode_cursors (source, cursor, updated_at) VALUES (?, ?, ?) ON CONFLICT(source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at")
    .run(source, cursor, opts.now ?? new Date().toISOString());
}

/** Whether `localDay`, or a later one, was already claimed for the daily intake. Claims nothing. */
export function episodeIntakeDayClaimed(localDay: string, opts: DbOption = {}): boolean {
  const claimed = getEpisodeCursor("_intake_day", opts);
  return claimed !== null && claimed >= localDay;
}

/**
 * Claims `localDay` for the scheduler's daily intake run (kept in
 * episode_cursors under a reserved key). False when that day, or a later
 * one, was already claimed.
 */
export function claimEpisodeIntakeDay(localDay: string, opts: WriteOpts = {}): boolean {
  const changes = open(opts)
    .prepare(
      "INSERT INTO episode_cursors (source, cursor, updated_at) VALUES ('_intake_day', ?, ?) " +
        "ON CONFLICT(source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at WHERE episode_cursors.cursor < excluded.cursor",
    )
    .run(localDay, opts.now ?? new Date().toISOString()).changes;
  return Number(changes) === 1;
}

// ---------------------------------------------------------------------------
// The consolidation queue

export const CONSOLIDATION_KINDS = ["person", "interaction", "person_fact", "story", "graph_node", "graph_edge", "practice"] as const;
export type ConsolidationKind = (typeof CONSOLIDATION_KINDS)[number];

export const CONSOLIDATION_STATUSES = ["proposed", "approved", "dismissed"] as const;
export type ConsolidationStatus = (typeof CONSOLIDATION_STATUSES)[number];

/** Where a candidate came from: the episode and the verbatim passage that supports it. */
export interface ConsolidationProvenance {
  episodeId: number | null;
  source: string;
  externalId: string;
  occurredAt: string;
  title: string;
  /** The words in the episode the candidate rests on. */
  passage: string;
  filePath: string | null;
  /** `rules` for the deterministic extractor, `agent` for an agent's staged extraction. */
  extractor: "rules" | "agent";
}

/** What approving a candidate writes. Each kind carries the fields its writer needs. */
export type ConsolidationPayload =
  | { kind: "person"; name: string; email?: string | null; role?: string | null; company?: string | null }
  | { kind: "interaction"; personName: string; personEmail?: string | null; company?: string | null; interactionKind: "call-note" | "interview" | "inbound-message" | "note"; summary: string; occurredAt: string }
  | { kind: "person_fact"; personName: string; personEmail?: string | null; company?: string | null; fact: string; occurredAt: string }
  | { kind: "story"; title: string; text: string; tags: string[]; date: string }
  | { kind: "graph_node"; nodeKind: string; name: string; summary?: string | null; fluencyTier?: string | null; lastPracticedAt?: string | null }
  | { kind: "graph_edge"; from: { kind: string; name: string }; to: { kind: string; name: string }; relation: string; rationale?: string | null }
  | { kind: "practice"; nodeId: number; nodeKind: string; name: string; lastPracticedAt: string };

export interface ConsolidationProposal {
  id: number;
  episodeId: number | null;
  kind: ConsolidationKind;
  dedupeKey: string;
  label: string;
  payload: ConsolidationPayload;
  provenance: ConsolidationProvenance;
  status: ConsolidationStatus;
  result: Record<string, unknown> | null;
  createdAt: string;
  decidedAt: string | null;
}

type ProposalRow = {
  id: number;
  episode_id: number | null;
  kind: ConsolidationKind;
  dedupe_key: string;
  label: string;
  payload: string;
  provenance: string;
  status: ConsolidationStatus;
  result: string | null;
  created_at: string;
  decided_at: string | null;
};

const toProposal = (row: ProposalRow): ConsolidationProposal => ({
  id: row.id,
  episodeId: row.episode_id,
  kind: row.kind,
  dedupeKey: row.dedupe_key,
  label: row.label,
  payload: parseJson<ConsolidationPayload>(row.payload, { kind: "story", title: "", text: "", tags: [], date: "" }),
  provenance: parseJson<ConsolidationProvenance>(row.provenance, {
    episodeId: row.episode_id, source: "", externalId: "", occurredAt: "", title: "", passage: "", filePath: null, extractor: "rules",
  }),
  status: row.status,
  result: parseJson<Record<string, unknown> | null>(row.result, null),
  createdAt: row.created_at,
  decidedAt: row.decided_at,
});

export interface StageProposalInput {
  episodeId: number | null;
  kind: ConsolidationKind;
  dedupeKey: string;
  label: string;
  payload: ConsolidationPayload;
  provenance: ConsolidationProvenance;
}

/**
 * Stages a candidate. A candidate with the same kind and dedupe key is
 * never staged twice, whatever became of the first (a dismissed candidate
 * stays dismissed when its episode is re-read).
 */
export function stageConsolidationProposal(input: StageProposalInput, opts: WriteOpts = {}): { proposal: ConsolidationProposal; created: boolean } {
  if (!CONSOLIDATION_KINDS.includes(input.kind)) throw new Error(`kind must be one of ${CONSOLIDATION_KINDS.join(", ")}`);
  if (input.payload.kind !== input.kind) throw new Error(`payload kind "${input.payload.kind}" does not match "${input.kind}"`);
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO consolidation_proposals (episode_id, kind, dedupe_key, label, payload, provenance, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(kind, dedupe_key) DO NOTHING`,
    )
    .run(input.episodeId, input.kind, input.dedupeKey, input.label, JSON.stringify(input.payload), JSON.stringify(input.provenance), now);
  const row = db.prepare("SELECT * FROM consolidation_proposals WHERE kind = ? AND dedupe_key = ?").get(input.kind, input.dedupeKey) as ProposalRow;
  return { proposal: toProposal(row), created: Number(result.changes) > 0 };
}

export function getConsolidationProposal(id: number, opts: DbOption = {}): ConsolidationProposal | null {
  const row = open(opts).prepare("SELECT * FROM consolidation_proposals WHERE id = ?").get(id) as ProposalRow | undefined;
  return row ? toProposal(row) : null;
}

export function listConsolidationProposals(
  filter: { status?: ConsolidationStatus; kind?: ConsolidationKind; episodeId?: number; limit?: number } = {},
  opts: DbOption = {},
): ConsolidationProposal[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (filter.status) {
    where.push("status = ?");
    params.push(filter.status);
  }
  if (filter.kind) {
    where.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.episodeId !== undefined) {
    where.push("episode_id = ?");
    params.push(filter.episodeId);
  }
  const sql = `SELECT * FROM consolidation_proposals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id${filter.limit ? " LIMIT ?" : ""}`;
  if (filter.limit) params.push(filter.limit);
  return (open(opts).prepare(sql).all(...params) as ProposalRow[]).map(toProposal);
}

export function countConsolidationProposals(opts: DbOption = {}): Record<ConsolidationStatus, number> {
  const rows = open(opts).prepare("SELECT status, COUNT(*) AS n FROM consolidation_proposals GROUP BY status").all() as Array<{ status: ConsolidationStatus; n: number }>;
  const counts: Record<ConsolidationStatus, number> = { proposed: 0, approved: 0, dismissed: 0 };
  for (const row of rows) counts[row.status] = row.n;
  return counts;
}

/** Replaces a still-proposed candidate's payload and label (the owner's edit before approving). */
export function editConsolidationProposal(id: number, edit: { label: string; payload: ConsolidationPayload }, opts: DbOption = {}): ConsolidationProposal {
  const db = open(opts);
  const current = getConsolidationProposal(id, { db });
  if (!current) throw new Error(`no consolidation proposal ${id}`);
  if (current.status !== "proposed") throw new Error(`proposal ${id} is already ${current.status}`);
  if (edit.payload.kind !== current.kind) throw new Error(`an edit cannot change proposal ${id} from ${current.kind} to ${edit.payload.kind}`);
  db.prepare("UPDATE consolidation_proposals SET label = ?, payload = ? WHERE id = ?").run(edit.label, JSON.stringify(edit.payload), id);
  return getConsolidationProposal(id, { db })!;
}

export function setConsolidationProposalStatus(
  id: number,
  status: Exclude<ConsolidationStatus, "proposed">,
  result: Record<string, unknown> | null,
  opts: WriteOpts = {},
): ConsolidationProposal {
  const db = open(opts);
  db.prepare("UPDATE consolidation_proposals SET status = ?, result = ?, decided_at = ? WHERE id = ?")
    .run(status, result ? JSON.stringify(result) : null, opts.now ?? new Date().toISOString(), id);
  const proposal = getConsolidationProposal(id, { db });
  if (!proposal) throw new Error(`no consolidation proposal ${id}`);
  return proposal;
}
