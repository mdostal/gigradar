// What the dashboard shows and asks for (#667). Both live in plain files, not
// the store: a restore replaces the store, and the result of that restore
// must survive it.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isReleaseVersion } from "./manifest.js";
import type { UpdateResult } from "./runner.js";

export const UPDATE_STATE_FILE = "update-state.json";
export const UPDATE_REQUEST_FILE = "update-request.json";
/** Where the updater unit moves the request before anything else runs, so a failing start cannot fire again and again. */
export const UPDATE_REQUEST_TAKEN_FILE = "update-request.taken.json";

/** As long as the updater unit may run (TimeoutStartSec); a "running" state older than this was left by an updater that died. */
export const UPDATE_RUN_LIMIT_MS = 3 * 60 * 60 * 1000;

export const UpdateRequestSchema = z.strictObject({
  action: z.enum(["update", "restore"]),
  /** Update: the version to move to. Default: the newest on offer. */
  target: z.string().refine(isReleaseVersion, { message: "not a release version" }).optional(),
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

export function readUpdateState(dataDir: string, now: Date = new Date()): UpdateState | null {
  const value = readJson(path.join(dataDir, UPDATE_STATE_FILE)) as UpdateState | null;
  if (!value || typeof value.status !== "string" || typeof value.message !== "string") return null;
  if (value.status === "running" && !(now.getTime() - Date.parse(value.at) < UPDATE_RUN_LIMIT_MS)) {
    return { ...value, status: "failed", message: "The updater stopped without a result (it was stopped or crashed). Check the running version; Restore puts the latest snapshot back if needed." };
  }
  return value;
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

/** Leaves a request for the updater service. Refuses while one waits or runs (`last` is the state from `readUpdateState`). */
export function writeUpdateRequest(serviceRoot: string, request: UpdateRequest, last: UpdateState | null = null): void {
  if (updateInFlight(serviceRoot, last)) throw new Error("An update or restore is already waiting or running.");
  const parsed = UpdateRequestSchema.parse(request);
  const file = path.join(serviceRoot, UPDATE_REQUEST_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(serviceRoot, { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  // A link, not a rename: it fails when another request got there first.
  try {
    fs.linkSync(tmp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("An update or restore is already waiting or running.");
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export type TakenRequest = { request: UpdateRequest } | { invalid: true } | null;

/**
 * Takes the waiting request, if any: reads it and removes the file, so it
 * runs once. The unit may have moved it aside first. A file that does not
 * parse is reported as invalid, never treated as "update to the newest".
 */
export function takeUpdateRequest(serviceRoot: string): TakenRequest {
  for (const name of [UPDATE_REQUEST_TAKEN_FILE, UPDATE_REQUEST_FILE]) {
    const file = path.join(serviceRoot, name);
    if (!fs.existsSync(file)) continue;
    const value = readJson(file);
    fs.rmSync(file, { force: true });
    const parsed = UpdateRequestSchema.safeParse(value);
    return parsed.success ? { request: parsed.data } : { invalid: true };
  }
  return null;
}

/** An update or restore waits for the updater, or is running now. */
export function updateInFlight(serviceRoot: string, last: UpdateState | null): boolean {
  return (
    last?.status === "running" ||
    fs.existsSync(path.join(serviceRoot, UPDATE_REQUEST_FILE)) ||
    fs.existsSync(path.join(serviceRoot, UPDATE_REQUEST_TAKEN_FILE))
  );
}
