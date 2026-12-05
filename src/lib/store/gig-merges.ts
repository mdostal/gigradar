import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { ensurePeopleSchema } from "./people.js";

type Row = Record<string, SQLInputValue> & { snapshot_rowid: number };
type Change = { before: Row; after: Row | null };
type Snapshot = Record<string, Change[]>;

// On a unique-key collision the first gig keeps the active record. The
// duplicate's full record stays in the undo snapshot.
const COLLISION_KEYS: Partial<Record<string, string[]>> = {
  applications: [],
  application_drafts: [],
  interview_prep: [],
  application_deadlines: ["kind", "source"],
  draft_phrase_removals: ["phrase"],
  person_applications: ["person_id"],
  company_applications: ["company_id"],
  needs_answer_gigs: ["needs_answer_id", "platform"],
  adapter_run_results: ["run_id"],
};

const TABLES = [
  "gigs", "applications", "application_stage_history", "application_drafts",
  "application_deadlines", "application_confirmation_emails", "draft_phrase_removals",
  "interview_prep", "interview_rounds", "assessment_requests", "inbox_followups",
  "autofire_decisions", "resume_review_suggestions", "adapter_run_results",
  "apply_queue", "apply_attempts", "needs_answer_gigs", "consent_log",
  "person_applications", "company_applications", "interactions", "gig_aliases",
] as const;

function rowsFor(db: DatabaseSync, table: string, keep: string, duplicate: string): Row[] {
  const key = table === "gigs" ? "key" : "gig_key";
  return db.prepare(`SELECT rowid AS snapshot_rowid, * FROM ${table} WHERE ${key} IN (?, ?) ORDER BY rowid`)
    .all(keep, duplicate) as Row[];
}

function moveRows(db: DatabaseSync, table: string, keep: string, duplicate: string): void {
  const collision = COLLISION_KEYS[table];
  if (collision) {
    const same = collision.map((column) => `AND kept.${column} IS discarded.${column}`).join(" ");
    db.prepare(`DELETE FROM ${table} AS discarded WHERE gig_key = ?
      AND EXISTS (SELECT 1 FROM ${table} AS kept WHERE kept.gig_key = ? ${same})`).run(duplicate, keep);
  }
  db.prepare(`UPDATE ${table} SET gig_key = ? WHERE gig_key = ?`).run(keep, duplicate);
}

export function listActiveGigMerges(opts: DbOption = {}): { id: number; keepKey: string; duplicateKey: string }[] {
  return (opts.db ?? getDb()).prepare(`
    SELECT id, keep_key AS keepKey, duplicate_key AS duplicateKey
    FROM gig_merges WHERE undone_at IS NULL ORDER BY id DESC
  `).all() as ReturnType<typeof listActiveGigMerges>;
}

export function mergeGigs(keepKey: string, duplicateKey: string, opts: DbOption = {}): { id: number } {
  if (keepKey === duplicateKey) throw new Error("Choose two different gigs.");
  const db = opts.db ?? getDb();
  ensurePeopleSchema(db);
  return withTransaction(db, () => {
    const active = db.prepare("SELECT id FROM gig_merges WHERE keep_key = ? AND duplicate_key = ? AND undone_at IS NULL")
      .get(keepKey, duplicateKey) as { id: number } | undefined;
    if (active) return { id: active.id };
    const before = new Map(TABLES.map((table) => [table, rowsFor(db, table, keepKey, duplicateKey)]));
    const gigs = before.get("gigs")!;
    const kept = gigs.find((gig) => gig.key === keepKey);
    const duplicate = gigs.find((gig) => gig.key === duplicateKey);
    if (!kept || !duplicate) throw new Error("Both gig keys must refer to existing gigs.");
    if (before.get("apply_queue")!.some((row) => row.state === "running") ||
        before.get("application_drafts")!.some((row) => row.status === "submitting")) {
      throw new Error("Wait for the active application submission before merging these gigs.");
    }

    db.exec("PRAGMA defer_foreign_keys = ON");
    const applications = before.get("applications")!;
    const primary = applications.find((app) => app.gig_key === keepKey);
    const secondary = applications.find((app) => app.gig_key === duplicateKey);
    if (secondary && (!primary || String(secondary.stage_updated_at ?? "") > String(primary.stage_updated_at ?? ""))) {
      if (primary) db.prepare("UPDATE applications SET stage = ?, stage_updated_at = ? WHERE gig_key = ?")
        .run(secondary.stage!, secondary.stage_updated_at ?? null, keepKey);
      db.prepare("UPDATE gigs SET status = ?, outcome_reason = ?, outcome_note = ? WHERE key = ?")
        .run(duplicate.status!, duplicate.outcome_reason ?? null, duplicate.outcome_note ?? null, keepKey);
    }

    for (const table of TABLES) {
      if (table !== "gigs") moveRows(db, table, keepKey, duplicateKey);
    }
    db.prepare("DELETE FROM gigs WHERE key = ?").run(duplicateKey);

    const snapshot: Snapshot = {};
    for (const table of TABLES) {
      const after = new Map(rowsFor(db, table, keepKey, duplicateKey).map((row) => [row.snapshot_rowid, row]));
      const changed = before.get(table)!.flatMap((row) => {
        const current = after.get(row.snapshot_rowid) ?? null;
        return JSON.stringify(row) === JSON.stringify(current) ? [] : [{ before: row, after: current }];
      });
      if (changed.length) snapshot[table] = changed;
    }

    db.prepare("INSERT INTO gig_aliases (alias_key, gig_key, source_id, external_id, url) VALUES (?, ?, ?, ?, ?)")
      .run(duplicateKey, keepKey, duplicate.source_id!, duplicate.external_id!, duplicate.url!);
    const result = db.prepare("INSERT INTO gig_merges (keep_key, duplicate_key, merged_at, snapshot) VALUES (?, ?, ?, ?)")
      .run(keepKey, duplicateKey, new Date().toISOString(), JSON.stringify(snapshot));
    return { id: Number(result.lastInsertRowid) };
  });
}

/** Restores only rows changed by this merge. Refuse to overwrite later edits. */
export function undoGigMerge(id: number, opts: DbOption = {}): { id: number } {
  const db = opts.db ?? getDb();
  ensurePeopleSchema(db);
  return withTransaction(db, () => {
    const merge = db.prepare("SELECT * FROM gig_merges WHERE id = ?").get(id) as
      | { keep_key: string; duplicate_key: string; snapshot: string; undone_at: string | null }
      | undefined;
    if (!merge) throw new Error("No merge with that ID.");
    if (merge.undone_at) return { id };
    const alias = db.prepare("DELETE FROM gig_aliases WHERE alias_key = ? AND gig_key = ?").run(merge.duplicate_key, merge.keep_key);
    if (Number(alias.changes) !== 1) throw new Error("Undo newer merges involving this gig first.");

    const snapshot = JSON.parse(merge.snapshot) as Snapshot;
    db.exec("PRAGMA defer_foreign_keys = ON");
    for (const table of TABLES) {
      const changes = snapshot[table] ?? [];
      for (const change of changes) {
        if (!change.after) continue;
        const current = db.prepare(`SELECT rowid AS snapshot_rowid, * FROM ${table} WHERE rowid = ?`).get(change.after.snapshot_rowid);
        // A schema update may add columns after the snapshot was taken.
        if (!current || Object.entries(change.after).some(([column, value]) => current[column] !== value)) {
          throw new Error("A record affected by this merge has changed since then. Undo would overwrite that edit.");
        }
        const { snapshot_rowid, ...fields } = change.before;
        const columns = Object.keys(fields);
        db.prepare(`UPDATE ${table} SET ${columns.map((column) => `"${column}" = ?`).join(", ")} WHERE rowid = ?`)
          .run(...Object.values(fields), snapshot_rowid);
      }
      for (const { before, after } of changes) {
        if (after) continue;
        const { snapshot_rowid: _, ...fields } = before;
        const columns = Object.keys(fields);
        db.prepare(`INSERT INTO ${table} (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
          .run(...Object.values(fields));
      }
    }
    db.prepare("UPDATE gig_merges SET undone_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    return { id };
  });
}
