// What the dashboard shows and asks for (#667). Both live in plain files, not
// the store: a restore replaces the store, and the result of that restore
// must survive it.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { UpdateResult } from "./runner.js";

export const UPDATE_STATE_FILE = "update-state.json";
export const UPDATE_REQUEST_FILE = "update-request.json";

export const UpdateRequestSchema = z.strictObject({
  action: z.enum(["update", "restore"]),
  /** Update: the version to move to. Default: the newest on offer. */
  target: z.string().optional(),
  confirmBreaking: z.boolean().default(false),
  /** Restore: the snapshot to put back. */
  snapshotId: z.string().optional(),
  requestedAt: z.string(),
});
export type UpdateRequest = z.infer<typeof UpdateRequestSchema>;

/** The last outcome, without the parts that only matter while it runs. */
export interface UpdateState {
  status: UpdateResult["status"] | "running";
  from: string;
  to: string | null;
  at: string;
  message: string;
  snapshotId?: string;
  reasons?: string[];
  staleSessions?: number;
  previousDir?: string;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function readUpdateState(dataDir: string): UpdateState | null {
  const value = readJson(path.join(dataDir, UPDATE_STATE_FILE)) as UpdateState | null;
  return value && typeof value.status === "string" && typeof value.message === "string" ? value : null;
}

export function writeUpdateState(dataDir: string, state: UpdateState): void {
  writeJson(path.join(dataDir, UPDATE_STATE_FILE), state);
}

export function stateFromResult(result: UpdateResult): UpdateState {
  return {
    status: result.status,
    from: result.from,
    to: result.to,
    at: result.at,
    message: result.message,
    snapshotId: result.snapshotId,
    reasons: result.plan?.reasons,
    staleSessions: result.staleSessions,
    previousDir: result.previousDir,
  };
}

/** Leaves a request for the updater service. Refuses while one is waiting. */
export function writeUpdateRequest(serviceRoot: string, request: UpdateRequest): void {
  const file = path.join(serviceRoot, UPDATE_REQUEST_FILE);
  if (fs.existsSync(file)) throw new Error("An update or restore is already waiting to run.");
  writeJson(file, UpdateRequestSchema.parse(request));
}

/** Takes the waiting request, if any: reads it and removes the file, so it runs once. */
export function takeUpdateRequest(serviceRoot: string): UpdateRequest | null {
  const file = path.join(serviceRoot, UPDATE_REQUEST_FILE);
  const value = readJson(file);
  fs.rmSync(file, { force: true });
  const parsed = UpdateRequestSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
