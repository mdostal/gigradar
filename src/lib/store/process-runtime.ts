import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export type ProcessRole = "scheduler" | "dashboard" | "mcp";
export type ProcessLaunchMode = "service" | "desktop" | "terminal";

export interface StoredProcessRuntime {
  role: ProcessRole;
  version: string;
  commit: string | null;
  startedAt: string;
  launchMode: ProcessLaunchMode;
  packaged: boolean;
  updatedAt: string;
}

export interface RecordProcessRuntimeInput {
  role: ProcessRole;
  version: string;
  commit: string | null;
  startedAt: string;
  launchMode: ProcessLaunchMode;
  packaged?: boolean;
  updatedAt?: string;
}

interface ProcessRuntimeRow {
  role: ProcessRole;
  version: string;
  commit_sha: string | null;
  started_at: string;
  launch_mode: ProcessLaunchMode;
  packaged: number;
  updated_at: string;
}

function toStored(row: ProcessRuntimeRow): StoredProcessRuntime {
  return {
    role: row.role,
    version: row.version,
    commit: row.commit_sha,
    startedAt: row.started_at,
    launchMode: row.launch_mode,
    packaged: row.packaged === 1,
    updatedAt: row.updated_at,
  };
}

export function recordProcessRuntime(
  input: RecordProcessRuntimeInput,
  opts: DbOption = {},
): StoredProcessRuntime {
  const db = opts.db ?? getDb();
  const updatedAt = input.updatedAt ?? input.startedAt;
  const packaged = input.packaged ? 1 : 0;
  db.prepare(
    `INSERT INTO process_runtime (role, version, commit_sha, started_at, launch_mode, packaged, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(role) DO UPDATE SET
       version = excluded.version,
       commit_sha = excluded.commit_sha,
       started_at = excluded.started_at,
       launch_mode = excluded.launch_mode,
       packaged = excluded.packaged,
       updated_at = excluded.updated_at`,
  ).run(input.role, input.version, input.commit, input.startedAt, input.launchMode, packaged, updatedAt);

  return {
    role: input.role,
    version: input.version,
    commit: input.commit,
    startedAt: input.startedAt,
    launchMode: input.launchMode,
    packaged: packaged === 1,
    updatedAt,
  };
}

export function getProcessRuntime(
  role: ProcessRole,
  opts: DbOption = {},
): StoredProcessRuntime | undefined {
  const db = opts.db ?? getDb();
  const row = db
    .prepare(
      `SELECT role, version, commit_sha, started_at, launch_mode, packaged, updated_at
       FROM process_runtime
       WHERE role = ?`,
    )
    .get(role) as ProcessRuntimeRow | undefined;
  return row ? toStored(row) : undefined;
}

export function listProcessRuntimes(opts: DbOption = {}): StoredProcessRuntime[] {
  const db = opts.db ?? getDb();
  const rows = db
    .prepare(
      `SELECT role, version, commit_sha, started_at, launch_mode, packaged, updated_at
       FROM process_runtime
       ORDER BY role ASC`,
    )
    .all() as unknown as ProcessRuntimeRow[];
  return rows.map(toStored);
}
