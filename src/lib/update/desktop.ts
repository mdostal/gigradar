// The desktop app's side of the update path (#757). Tauri's updater finds,
// downloads and signature-checks the new bundle; this decides whether it may
// go on, the same way the service updater does: the signed release feed and
// planUpdate (as planUpdateTo), the busy check, a checked snapshot before
// the install, and a health check after the restart.
//
// Installing a bundle ends the process, so the work is split in two. Before
// the install, prepareDesktopUpdate() leaves a pending record in the data
// dir; after the restart, finishDesktopUpdate() finds it and checks the new
// version. The Rust side (src-tauri/src/updater.rs) runs both through
// desktop-cli.ts and decides what a failed check means: swap the old bundle
// back and restore, or offer Restore. Nothing here sends anything or touches
// the submit policy.
import fs from "node:fs";
import path from "node:path";
import type { BusyWork } from "./busy.js";
import { compareVersions, planUpdateTo, type FetchedRelease, type UpdatePlan } from "./manifest.js";
import { breakingSummary } from "./plan-text.js";
import { createSnapshot, PartialRestoreError, pruneSnapshots, restoreSnapshot, type SnapshotLocation } from "./snapshot.js";
import { writeUpdateState, type UpdateState } from "./state.js";

/** The record an update leaves between the install and the restart. */
export const DESKTOP_PENDING_FILE = "desktop-update.json";
/** The last version that failed its health check, so it is not installed again unasked. */
export const DESKTOP_FAILED_FILE = "desktop-update-failed.json";

export interface DesktopDeps {
  location: SnapshotLocation;
  /** The running app's version, from the bundle itself. */
  current: string;
  /** The signed release feed. Throws when it cannot be read. */
  releases: () => Promise<FetchedRelease[]>;
  findBusyWork: () => BusyWork[];
  /** The fingerprint of the schedule, submit policy and kill switch (health.ts). */
  guardedSettings: () => string;
  /** The running app after the restart: store at the schema, dashboard, MCP tools. */
  healthCheck: (expectedSchema: number) => Promise<string[]>;
  retentionDays?: number;
  now?: () => Date;
}

interface PendingUpdate {
  from: string;
  to: string;
  snapshotId: string;
  schemaVersion: number | null;
  guardedSettings: string;
  at: string;
}

export type DesktopPlan =
  | { status: "up-to-date"; current: string }
  | { status: "planned"; current: string; target: string; kind: UpdatePlan["kind"]; summary: string | null; reasons: string[]; schemaVersion: number | null };

export type PrepareResult =
  | { status: "up-to-date" }
  | { status: "needs-confirmation"; plan: DesktopPlan & { status: "planned" } }
  | { status: "busy"; busy: BusyWork[]; message: string }
  | { status: "failed"; message: string }
  | { status: "ready"; snapshotId: string; plan: DesktopPlan & { status: "planned" } };

export type FinishResult =
  | { status: "none" }
  | { status: "updated"; from: string; to: string }
  | { status: "unhealthy"; from: string; to: string; snapshotId: string; problems: string[] }
  | { status: "not-installed"; from: string; to: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pendingFile(deps: DesktopDeps): string {
  return path.join(deps.location.dataDir, DESKTOP_PENDING_FILE);
}

function readPending(deps: DesktopDeps): PendingUpdate | null {
  try {
    const value = JSON.parse(fs.readFileSync(pendingFile(deps), "utf8")) as PendingUpdate;
    return typeof value.from === "string" && typeof value.to === "string" && typeof value.snapshotId === "string" ? value : null;
  } catch {
    return null;
  }
}

function writePending(deps: DesktopDeps, pending: PendingUpdate): void {
  const file = pendingFile(deps);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readFailed(deps: DesktopDeps): { version: string; at: string } | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(deps.location.dataDir, DESKTOP_FAILED_FILE), "utf8")) as { version: string; at: string };
    return typeof value.version === "string" && typeof value.at === "string" ? value : null;
  } catch {
    return null;
  }
}

function busyMessage(busy: BusyWork[]): string {
  return `Waiting to restart: ${busy.map((work) => work.label).join(", ")}.`;
}

/**
 * Plans the update to `target`. A feed that cannot be read makes it
 * breaking, so the owner is asked rather than the update being blocked.
 */
export async function planDesktopUpdate(deps: DesktopDeps, target: string): Promise<DesktopPlan> {
  let releases: FetchedRelease[];
  let feedProblem: string | null = null;
  try {
    releases = await deps.releases();
  } catch (error) {
    releases = [];
    feedProblem = `The release feed could not be read: ${describe(error)}`;
  }
  const plan = planUpdateTo(deps.current, releases, target);
  if (!plan) return { status: "up-to-date", current: deps.current };
  const reasons = feedProblem ? [feedProblem] : [...plan.reasons];
  // A version that failed after its last install is asked about, not
  // installed again on its own after the rollback.
  const failed = readFailed(deps);
  const failedBefore = failed !== null && compareVersions(failed.version, plan.target) === 0;
  if (failedBefore) reasons.push(`${plan.target} failed its health check when it was installed on ${failed.at.slice(0, 10)}.`);
  const kind = failedBefore ? "breaking" : plan.kind;
  return {
    status: "planned",
    current: plan.current,
    target: plan.target,
    kind,
    summary: kind === "breaking" ? breakingSummary(plan.target) : null,
    reasons,
    schemaVersion: plan.schemaVersion,
  };
}

/**
 * Everything before the install: plan, ask first when breaking, wait for
 * running work, snapshot. Only "ready" lets the install go on, and then the
 * pending record says what to check after the restart.
 */
export async function prepareDesktopUpdate(deps: DesktopDeps, opts: { target: string; confirmBreaking?: boolean }): Promise<PrepareResult> {
  const now = deps.now ?? (() => new Date());
  const state = (status: UpdateState["status"], to: string | null, message: string, extra: Partial<UpdateState> = {}) =>
    writeUpdateState(deps.location.dataDir, { status, from: deps.current, to, at: now().toISOString(), message, ...extra });

  const plan = await planDesktopUpdate(deps, opts.target);
  if (plan.status === "up-to-date") return { status: "up-to-date" };
  if (plan.kind === "breaking" && !opts.confirmBreaking) {
    state("needs-confirmation", plan.target, plan.summary ?? "", { reasons: plan.reasons });
    return { status: "needs-confirmation", plan };
  }
  const busy = deps.findBusyWork();
  if (busy.length > 0) {
    const message = busyMessage(busy);
    state("busy", plan.target, message);
    return { status: "busy", busy, message };
  }
  let snapshotId: string;
  try {
    const snapshot = await createSnapshot(deps.location, { fromVersion: deps.current, toVersion: plan.target, retentionDays: deps.retentionDays, now: now() });
    snapshotId = snapshot.id;
  } catch (error) {
    const message = `The snapshot failed, so nothing was installed: ${describe(error)}`;
    state("failed", plan.target, message);
    return { status: "failed", message };
  }
  // Work that started while the snapshot was taken would be cut off, and
  // its writes are not in the snapshot.
  const late = deps.findBusyWork();
  if (late.length > 0) {
    const message = busyMessage(late);
    state("busy", plan.target, message);
    return { status: "busy", busy: late, message };
  }
  writePending(deps, {
    from: deps.current,
    to: plan.target,
    snapshotId,
    schemaVersion: plan.schemaVersion,
    guardedSettings: deps.guardedSettings(),
    at: now().toISOString(),
  });
  state("running", plan.target, `Installing ${plan.target}.`, { snapshotId });
  return { status: "ready", snapshotId, plan };
}

/**
 * Runs on every launch. After an install it checks the new version; a check
 * that fails returns the snapshot, so the caller can roll back or offer Restore.
 */
export async function finishDesktopUpdate(deps: DesktopDeps): Promise<FinishResult> {
  const now = deps.now ?? (() => new Date());
  const pending = readPending(deps);
  if (!pending) return { status: "none" };
  const { from, to, snapshotId } = pending;
  const state = (status: UpdateState["status"], message: string, extra: Partial<UpdateState> = {}) =>
    writeUpdateState(deps.location.dataDir, { status, from, to, at: now().toISOString(), message, snapshotId, ...extra });
  // A verdict is given once; the next launch starts clean.
  fs.rmSync(pendingFile(deps), { force: true });

  if (compareVersions(deps.current, to) !== 0) {
    if (compareVersions(deps.current, from) === 0) {
      state("failed", `${to} did not install; ${from} is still running and nothing was changed.`);
      return { status: "not-installed", from, to };
    }
    return { status: "none" };
  }
  const problems = await deps.healthCheck(pending.schemaVersion ?? 0).catch((error) => [`the health check failed: ${describe(error)}`]);
  if (deps.guardedSettings() !== pending.guardedSettings) problems.push("the schedule, submit policy or kill switch changed during the update");
  const failedFile = path.join(deps.location.dataDir, DESKTOP_FAILED_FILE);
  if (problems.length > 0) {
    fs.writeFileSync(failedFile, `${JSON.stringify({ version: to, at: now().toISOString() })}\n`, { mode: 0o600 });
    state("failed", `${to} failed its health check: ${problems.join("; ")}. Snapshot ${snapshotId} holds the data from before.`);
    return { status: "unhealthy", from, to, snapshotId, problems };
  }
  fs.rmSync(failedFile, { force: true });
  state("updated", `Updated from ${from} to ${to}.`);
  pruneSnapshots(deps.location, now());
  return { status: "updated", from, to };
}

/**
 * Puts a snapshot back. Every program that uses the store must be stopped
 * first (the caller stops the sidecar). `rollback` marks a restore that
 * goes with swapping the old bundle back after a failed health check.
 */
export function restoreDesktopSnapshot(
  deps: DesktopDeps,
  opts: { snapshotId: string; rollback?: boolean; to?: string | null },
): { status: "restored" | "rolled-back" | "restore-failed" | "rollback-failed"; message: string } {
  const now = deps.now ?? (() => new Date());
  const rollback = opts.rollback ?? false;
  const finish = (status: "restored" | "rolled-back" | "restore-failed" | "rollback-failed", message: string) => {
    writeUpdateState(deps.location.dataDir, { status, from: deps.current, to: opts.to ?? null, at: now().toISOString(), message, snapshotId: opts.snapshotId });
    return { status, message };
  };
  try {
    const record = restoreSnapshot(deps.location, opts.snapshotId);
    return rollback
      ? finish("rolled-back", `Rolled back to ${record.fromVersion}: the data from before the update is back.`)
      : finish("restored", `Restored snapshot ${record.id} from before ${record.toVersion}.`);
  } catch (error) {
    const partial = error instanceof PartialRestoreError ? " The store was already replaced; restore again." : "";
    return finish(rollback ? "rollback-failed" : "restore-failed", `Restoring snapshot ${opts.snapshotId} failed: ${describe(error)}.${partial}`);
  }
}

/** Records an outcome only the Rust side knows (a bundle swap that failed). */
export function recordDesktopResult(deps: DesktopDeps, result: Pick<UpdateState, "status" | "to" | "message" | "snapshotId">): void {
  const now = deps.now ?? (() => new Date());
  writeUpdateState(deps.location.dataDir, { ...result, from: deps.current, at: now().toISOString() });
}
