// Long work that a restart must not cut off (#667). Scans and mail sweeps
// leave nothing else in the store while they run, so they mark themselves
// here; the updater waits until no mark is left. A mark never stops the
// work it describes: writing or removing one fails quietly.
import crypto from "node:crypto";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export type WorkKind = "scan" | "mail-sweep";

/** A mark lapses after this long even if its program never removed it. */
export const DEFAULT_WORK_TTL_MS = 2 * 60 * 60 * 1000;

export interface WorkMark {
  id: string;
  kind: WorkKind;
  pid: number;
  startedAt: string;
  expiresAt: string;
}

/** True unless the process is known to be gone. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function beginWork(kind: WorkKind, opts: DbOption & { now?: Date; ttlMs?: number } = {}): string {
  const id = crypto.randomUUID();
  const now = opts.now ?? new Date();
  (opts.db ?? getDb())
    .prepare("INSERT INTO work_in_progress (id, kind, pid, started_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, kind, process.pid, now.toISOString(), new Date(now.getTime() + (opts.ttlMs ?? DEFAULT_WORK_TTL_MS)).toISOString());
  return id;
}

export function endWork(id: string, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("DELETE FROM work_in_progress WHERE id = ?").run(id);
}

/** Marks that still count: not expired, and their program still runs. Lapsed ones are deleted. */
export function listWorkInProgress(opts: DbOption & { now?: Date; alive?: (pid: number) => boolean } = {}): WorkMark[] {
  const db = opts.db ?? getDb();
  const now = (opts.now ?? new Date()).toISOString();
  const alive = opts.alive ?? isAlive;
  const rows = db.prepare("SELECT id, kind, pid, started_at, expires_at FROM work_in_progress ORDER BY started_at").all() as Array<{
    id: string;
    kind: WorkKind;
    pid: number;
    started_at: string;
    expires_at: string;
  }>;
  const marks: WorkMark[] = [];
  for (const row of rows) {
    if (row.expires_at <= now || !alive(row.pid)) {
      db.prepare("DELETE FROM work_in_progress WHERE id = ?").run(row.id);
      continue;
    }
    marks.push({ id: row.id, kind: row.kind, pid: row.pid, startedAt: row.started_at, expiresAt: row.expires_at });
  }
  return marks;
}

/** Runs `work` with a mark of `kind` in place. */
export async function withWorkInProgress<T>(kind: WorkKind, work: () => Promise<T>, opts: DbOption = {}): Promise<T> {
  let id: string | undefined;
  try {
    id = beginWork(kind, opts);
  } catch {
    // A busy or missing store must not stop a scan or a sweep.
  }
  try {
    return await work();
  } finally {
    if (id) {
      try {
        endWork(id, opts);
      } catch {
        // Lapses by itself: its program ends or expires_at passes.
      }
    }
  }
}
