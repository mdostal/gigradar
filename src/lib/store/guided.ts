// PANT-3920 (#722): the guided session's persisted state (`guided_sessions`,
// schema.ts). One row per session id; the service uses one id. A write names
// the revision it read, so two agents (or an agent and the panel) acting on
// the same stale state cannot both win.
import type { GuidedState } from "../apply/guided/session.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const GUIDED_SESSION_ID = "current";

export class StaleGuidedSession extends Error {
  constructor(expected: number, actual: number) {
    super(`The guided session changed (revision ${actual}, this write was made from ${expected}). Read it again.`);
    this.name = "StaleGuidedSession";
  }
}

export function loadGuidedState(opts: DbOption & { id?: string } = {}): GuidedState | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT state_json FROM guided_sessions WHERE id = ?").get(opts.id ?? GUIDED_SESSION_ID) as
    | { state_json: string }
    | undefined;
  return row ? (JSON.parse(row.state_json) as GuidedState) : undefined;
}

/**
 * Store `next`. `expected` is the revision the change was made from:
 * undefined means "there was no session". Refused with StaleGuidedSession
 * when the stored revision is not that one.
 */
export function saveGuidedState(next: GuidedState, expected: number | undefined, opts: DbOption & { id?: string; now?: string } = {}): void {
  const db = opts.db ?? getDb();
  const id = opts.id ?? GUIDED_SESSION_ID;
  withTransaction(db, () => {
    const row = db.prepare("SELECT revision FROM guided_sessions WHERE id = ?").get(id) as { revision: number } | undefined;
    if ((row?.revision ?? undefined) !== expected) throw new StaleGuidedSession(expected ?? 0, row?.revision ?? 0);
    db.prepare(`INSERT INTO guided_sessions (id, state_json, revision, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state_json = excluded.state_json, revision = excluded.revision, updated_at = excluded.updated_at`)
      .run(id, JSON.stringify(next), next.revision, opts.now ?? new Date().toISOString());
  });
}

export function clearGuidedState(opts: DbOption & { id?: string } = {}): void {
  (opts.db ?? getDb()).prepare("DELETE FROM guided_sessions WHERE id = ?").run(opts.id ?? GUIDED_SESSION_ID);
}
