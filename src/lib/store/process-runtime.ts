import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export type ProcessRole = "scheduler" | "dashboard" | "mcp";
export type ProcessLaunchMode = "service" | "desktop" | "terminal";

/** One running program. Holds no folder path, user name or command line. */
export interface ProcessInstance {
  /** Random, one per process. */
  id: string;
  role: ProcessRole;
  /** Short hash of the folder the program was started from. */
  copyId: string;
  version: string;
  commit: string | null;
  startedAt: string;
  launchMode: ProcessLaunchMode;
  packaged: boolean;
  pid: number;
  /** The MCP client's own name. */
  clientName: string | null;
}

interface ProcessInstanceRow {
  id: string;
  role: ProcessRole;
  copy_id: string;
  version: string;
  commit_sha: string | null;
  started_at: string;
  launch_mode: ProcessLaunchMode;
  packaged: number;
  pid: number;
  client_name: string | null;
}

/** Adds the program's row, or renews its sign of life. A row that was removed meanwhile comes back. */
export function writeProcessInstance(entry: ProcessInstance, seenAt: string, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare(
    `INSERT INTO process_instances
       (id, role, copy_id, version, commit_sha, started_at, launch_mode, packaged, pid, client_name, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET client_name = excluded.client_name, last_seen_at = excluded.last_seen_at`,
  ).run(
    entry.id, entry.role, entry.copyId, entry.version, entry.commit, entry.startedAt, entry.launchMode,
    entry.packaged ? 1 : 0, entry.pid, entry.clientName, seenAt,
  );
}

export function removeProcessInstance(id: string, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("DELETE FROM process_instances WHERE id = ?").run(id);
}

/** Deletes the rows of programs whose last sign of life is older than `before`. */
export function pruneProcessInstances(before: string, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare("DELETE FROM process_instances WHERE last_seen_at < ?").run(before);
}

/** Programs with a sign of life after `after`. */
export function listProcessInstances(after: string, opts: DbOption = {}): ProcessInstance[] {
  const rows = (opts.db ?? getDb())
    .prepare("SELECT * FROM process_instances WHERE last_seen_at > ?")
    .all(after) as unknown as ProcessInstanceRow[];
  return rows.map((row) => ({
    id: row.id,
    role: row.role,
    copyId: row.copy_id,
    version: row.version,
    commit: row.commit_sha,
    startedAt: row.started_at,
    launchMode: row.launch_mode,
    packaged: row.packaged === 1,
    pid: row.pid,
    clientName: row.client_name,
  }));
}
