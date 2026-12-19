// Dated copies of what a board's applications list said (#302). The rows
// are the owner's own application list, kept in the owner's own database
// so stage history can be rebuilt; nothing here is logged, and a run's
// summary (tracker-runs.ts) still carries counts only.
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export type TrackerSnapshotVia = "fetch" | "import";

export interface StoredTrackerSnapshot<Row = unknown> {
  id: number;
  trackerId: string;
  /** When the page was first read with these rows. */
  takenAt: string;
  /** The latest read that showed the very same rows. */
  lastSeenAt: string;
  via: TrackerSnapshotVia;
  rows: Row[];
}

interface DbRow {
  id: number;
  tracker_id: string;
  taken_at: string;
  last_seen_at: string;
  via: string;
  rows: string;
}

function toSnapshot<Row>(row: DbRow): StoredTrackerSnapshot<Row> {
  return { id: row.id, trackerId: row.tracker_id, takenAt: row.taken_at, lastSeenAt: row.last_seen_at, via: row.via as TrackerSnapshotVia, rows: JSON.parse(row.rows) as Row[] };
}

/**
 * Stores one read of a board. When the tracker's latest snapshot holds the
 * same rows, that one's `lastSeenAt` moves forward instead (a daily sync of
 * an unchanged list adds no row). Returns the snapshot's id.
 */
export function saveTrackerSnapshot(
  snapshot: { trackerId: string; takenAt?: string; via: TrackerSnapshotVia; rows: readonly unknown[] },
  opts: DbOption = {},
): number {
  const db = opts.db ?? getDb();
  const at = new Date(snapshot.takenAt ?? Date.now()).toISOString();
  const rows = JSON.stringify(snapshot.rows);
  const latest = db.prepare("SELECT id, rows, last_seen_at FROM tracker_snapshots WHERE tracker_id = ? ORDER BY id DESC LIMIT 1").get(snapshot.trackerId) as
    | { id: number; rows: string; last_seen_at: string }
    | undefined;
  if (latest && latest.rows === rows) {
    if (at > latest.last_seen_at) db.prepare("UPDATE tracker_snapshots SET last_seen_at = ? WHERE id = ?").run(at, latest.id);
    return latest.id;
  }
  const info = db.prepare("INSERT INTO tracker_snapshots (tracker_id, taken_at, last_seen_at, via, row_count, rows) VALUES (?, ?, ?, ?, ?, ?)").run(
    snapshot.trackerId,
    at,
    at,
    snapshot.via,
    snapshot.rows.length,
    rows,
  );
  return Number(info.lastInsertRowid);
}

/** A tracker's snapshots, oldest first (the order to replay them in). */
export function listTrackerSnapshots<Row = unknown>(filter: { trackerId: string }, opts: DbOption = {}): StoredTrackerSnapshot<Row>[] {
  const rows = (opts.db ?? getDb()).prepare("SELECT * FROM tracker_snapshots WHERE tracker_id = ? ORDER BY taken_at, id").all(filter.trackerId) as unknown as DbRow[];
  return rows.map((row) => toSnapshot<Row>(row));
}
