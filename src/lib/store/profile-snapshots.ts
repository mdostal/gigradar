import { diffProfileFields, type ProfileSnapshot } from "../accounts/profile-snapshot.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

interface Row {
  snapshot: string;
}

export function latestProfileSnapshotTimes(opts: DbOption = {}): Map<string, string> {
  const rows = (opts.db ?? getDb()).prepare(
    "SELECT account_id, MAX(taken_at) AS taken_at FROM profile_snapshots GROUP BY account_id",
  ).all() as { account_id: string; taken_at: string }[];
  return new Map(rows.map((row) => [row.account_id, row.taken_at]));
}

export function recordProfileSnapshots(snapshots: readonly ProfileSnapshot[], opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const previousForView = db.prepare(`
      SELECT snapshot FROM profile_snapshots
      WHERE account_id = ? AND platform = ? AND view = ? AND taken_at <= ?
      ORDER BY taken_at DESC, id DESC LIMIT 1
    `);
    const insert = db.prepare(`
      INSERT INTO profile_snapshots (account_id, platform, view, taken_at, snapshot)
      VALUES (?, ?, ?, ?, ?)
    `);
    return snapshots.map((snapshot) => {
      const { accountId, platform, view, takenAt } = snapshot;
      const row = previousForView.get(accountId, platform, view, takenAt) as Row | undefined;
      const previous = row ? JSON.parse(row.snapshot) as ProfileSnapshot : undefined;
      insert.run(accountId, platform, view, takenAt, JSON.stringify(snapshot));
      return {
        snapshot,
        previousTakenAt: previous?.takenAt ?? null,
        changes: previous ? diffProfileFields(previous.fields, snapshot.fields) : [],
      };
    });
  });
}

export function latestProfileViews(accountId: string, platform: string, opts: DbOption = {}): ProfileSnapshot[] {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT snapshot FROM (
      SELECT snapshot, view, ROW_NUMBER() OVER (PARTITION BY view ORDER BY taken_at DESC, id DESC) AS recency
      FROM profile_snapshots WHERE account_id = ? AND platform = ?
    ) WHERE recency = 1 ORDER BY view
  `).all(accountId, platform) as unknown as Row[];
  return rows.map((row) => JSON.parse(row.snapshot) as ProfileSnapshot);
}

/** Start of the current uninterrupted revision for each profile view. */
export function profileViewRevisions(accountId: string, platform: string, at: string, opts: DbOption = {}) {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT id, snapshot FROM profile_snapshots
    WHERE account_id = ? AND platform = ? AND taken_at <= ?
    ORDER BY taken_at DESC, id DESC
  `).all(accountId, platform, at) as unknown as (Row & { id: number })[];
  const revisions = new Map<ProfileSnapshot["view"], { id: number; startedAt: string; snapshot: ProfileSnapshot; previous?: ProfileSnapshot }>();
  for (const row of rows) {
    const snapshot = JSON.parse(row.snapshot) as ProfileSnapshot;
    const revision = revisions.get(snapshot.view);
    if (!revision) {
      revisions.set(snapshot.view, { id: row.id, startedAt: snapshot.takenAt, snapshot });
    } else if (!revision.previous) {
      if (revision.snapshot.url === snapshot.url && !diffProfileFields(snapshot.fields, revision.snapshot.fields).length) {
        revision.id = row.id;
        revision.startedAt = snapshot.takenAt;
      } else {
        revision.previous = snapshot;
      }
    }
  }
  return revisions;
}
