// One update, start to end (#667). The steps are the same for every
// install; what differs (where the code lives, how programs stop and start)
// is behind `UpdateHost`, so tests drive the whole flow with a fake host.
//
//   plan -> (breaking: stop unless confirmed) -> build beside the running copy
//   -> wait until no scan, apply run, mail sweep or interview is running
//   -> snapshot (checked) -> hold and stop every program -> switch the code
//   -> start them together -> health check -> on failure: switch back,
//   restore the snapshot, start again.
//
// Nothing here sends anything or touches the submit policy: the health check
// only compares a fingerprint of it.
import type { BusyWork } from "./busy.js";
import { planUpdate, type FetchedRelease, type UpdatePlan } from "./manifest.js";
import type { SnapshotListing } from "./snapshot.js";

export interface PreparedRelease {
  version: string;
  /** Where the built code sits until it is switched in. */
  dir: string;
}

export interface UpdateHost {
  currentVersion(): string;
  fetchReleases(): Promise<FetchedRelease[]>;
  /** Fetches and builds `version` beside the running copy. Nothing running changes. */
  prepare(version: string): Promise<PreparedRelease>;
  findBusyWork(): BusyWork[];
  snapshot(plan: UpdatePlan): Promise<SnapshotListing>;
  restore(snapshot: SnapshotListing): Promise<void>;
  /** A fingerprint of the schedule and submit policy, compared before and after. Never the values. */
  guardedSettings(): string;
  /**
   * Stops the dashboard and scheduler and keeps any of them, or a new MCP
   * session, from starting. With `endSessions`, open MCP sessions end too:
   * their clients start new ones, which wait at the hold.
   */
  holdAndStop(opts?: { endSessions?: boolean }): Promise<void>;
  /** Points the install at `dir`; returns the folder it pointed at before. */
  switchTo(dir: string): Promise<string>;
  /** Lifts the hold: the dashboard and scheduler start again, on the same code. */
  release(): Promise<void>;
  /** Problems after the restart: an empty list means healthy. */
  healthCheck(): Promise<string[]>;
  /** How many MCP sessions run older code; they see new tools only after their client restarts them. */
  staleSessions(): number;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

export type UpdateStatus =
  | "up-to-date"
  | "needs-confirmation"
  | "busy"
  | "failed"
  | "updated"
  | "rolled-back"
  | "rollback-failed"
  | "restored"
  | "restore-failed";

export interface UpdateResult {
  status: UpdateStatus;
  from: string;
  to: string | null;
  at: string;
  /** Plain language, for the dashboard. */
  message: string;
  plan?: UpdatePlan;
  busy?: BusyWork[];
  snapshotId?: string;
  problems?: string[];
  /** MCP sessions to restart by hand to see the new tools. */
  staleSessions?: number;
  /** The folder the code ran from before the switch, for the Restore button. */
  previousDir?: string;
}

export interface RunUpdateOptions {
  /** Default: the newest version on offer. */
  target?: string;
  /** The owner read what a breaking update changes and said go. */
  confirmBreaking?: boolean;
  /** How long to wait for running work before asking instead. Default 30 minutes. */
  waitForIdleMs?: number;
  pollMs?: number;
}

const DEFAULT_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_POLL_MS = 15 * 1000;
const SNAPSHOT_ATTEMPTS = 3;

/** Drops credentials from URLs (`https://user:token@host`), which a failed git command prints. */
export function redactUrls(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1***@");
}

function describe(error: unknown): string {
  return redactUrls(error instanceof Error ? error.message : String(error));
}

async function waitForIdle(host: UpdateHost, waitMs: number, pollMs: number): Promise<BusyWork[]> {
  const until = host.now().getTime() + waitMs;
  for (;;) {
    const busy = host.findBusyWork();
    if (busy.length === 0 || host.now().getTime() >= until) return busy;
    await host.sleep(pollMs);
  }
}

/** Runs one update. Never throws: every outcome is a result the dashboard can show. */
export async function runUpdate(host: UpdateHost, opts: RunUpdateOptions = {}): Promise<UpdateResult> {
  const from = host.currentVersion();
  const result = (status: UpdateStatus, to: string | null, message: string, extra: Partial<UpdateResult> = {}): UpdateResult => ({
    status,
    from,
    to,
    at: host.now().toISOString(),
    message,
    ...extra,
  });

  let plan: UpdatePlan | null;
  try {
    plan = planUpdate(from, await host.fetchReleases(), opts.target);
  } catch (error) {
    return result("failed", opts.target ?? null, `Could not read the releases: ${describe(error)}`);
  }
  if (!plan) return result("up-to-date", null, opts.target ? `${opts.target} is not on offer.` : `${from} is the newest version on offer.`);
  if (plan.kind === "breaking" && !opts.confirmBreaking) {
    return result("needs-confirmation", plan.target, `Updating to ${plan.target} is breaking. Read what changes, then confirm.`, { plan });
  }

  let prepared: PreparedRelease;
  try {
    prepared = await host.prepare(plan.target);
  } catch (error) {
    return result("failed", plan.target, `Could not build ${plan.target}; nothing was changed: ${describe(error)}`, { plan });
  }

  // Work that starts while the snapshot is taken would be cut off by the
  // stop, and its writes would miss the snapshot: check again, and take a new
  // snapshot after it ends. Older snapshots simply expire.
  const waitMs = opts.waitForIdleMs ?? DEFAULT_WAIT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  let snapshot: SnapshotListing | undefined;
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS && !snapshot; attempt += 1) {
    const busy = await waitForIdle(host, waitMs, pollMs);
    if (busy.length > 0) {
      return result("busy", plan.target, `Not restarted, because ${busy.map((work) => work.label).join(" and ")}. Try again when it is done.`, { plan, busy });
    }
    let taken: SnapshotListing;
    try {
      taken = await host.snapshot(plan);
    } catch (error) {
      return result("failed", plan.target, `The snapshot failed its check, so the update did not go on: ${describe(error)}`, { plan });
    }
    if (host.findBusyWork().length === 0) snapshot = taken;
  }
  if (!snapshot) {
    return result("busy", plan.target, "Not restarted, because new work kept starting while the snapshot was taken. Try again later.", { plan });
  }
  const guarded = host.guardedSettings();

  let previous: string | undefined;
  const problems: string[] = [];
  // A breaking update ends open agent sessions as well: old code must not
  // keep running on data the new version has changed.
  const endSessions = plan.kind === "breaking";
  try {
    await host.holdAndStop({ endSessions });
    previous = await host.switchTo(prepared.dir);
    await host.release();
    problems.push(...(await host.healthCheck()));
    if (host.guardedSettings() !== guarded) problems.push("the schedule or submit policy changed");
  } catch (error) {
    problems.push(describe(error));
  }

  if (problems.length === 0) {
    const stale = endSessions ? 0 : host.staleSessions();
    const sessions = endSessions
      ? " Open agent sessions were ended; their clients start new ones on the new version."
      : stale > 0 ? ` Restart ${stale === 1 ? "the open agent session" : `the ${stale} open agent sessions`} to see the new tools.` : "";
    return result("updated", plan.target, `Updated to ${plan.target}.${sessions}`, { plan, snapshotId: snapshot.id, staleSessions: stale, previousDir: previous });
  }

  // Nothing was switched (the programs did not stop): the code and data are
  // as they were, so only lift the hold.
  if (previous === undefined) {
    await host.release().catch(() => undefined);
    return result("failed", plan.target, `The update to ${plan.target} did not start, nothing was changed: ${problems.join("; ")}`, { plan, snapshotId: snapshot.id, problems });
  }

  // Roll back: the old code on the data as it was before the update.
  try {
    await host.holdAndStop();
    await host.switchTo(previous);
    await host.restore(snapshot);
    await host.release();
    const after = await host.healthCheck();
    if (after.length > 0) throw new Error(after.join("; "));
    return result("rolled-back", plan.target, `The update to ${plan.target} failed its health check and was undone; ${from} runs on the data from before.`, {
      plan,
      snapshotId: snapshot.id,
      problems,
    });
  } catch (error) {
    // Never leave the install held: a dashboard that runs can still restore.
    await host.release().catch(() => undefined);
    return result(
      "rollback-failed",
      plan.target,
      `The update failed and so did the automatic restore (${describe(error)}). Restore snapshot ${snapshot.id} from the Updates card, or run \`run.sh update --restore ${snapshot.id}\`.`,
      { plan, snapshotId: snapshot.id, problems },
    );
  }
}

export interface RunRestoreOptions {
  /** The code the snapshot was taken under, when it is no longer the code that runs. */
  codeDir?: string;
  waitForIdleMs?: number;
  pollMs?: number;
}

/**
 * The Restore button: puts a snapshot back, and the code it was taken under
 * when that changed since. Waits for running work like an update does.
 */
export async function runRestore(host: UpdateHost, snapshot: SnapshotListing, opts: RunRestoreOptions = {}): Promise<UpdateResult> {
  const from = host.currentVersion();
  const result = (status: UpdateStatus, message: string, extra: Partial<UpdateResult> = {}): UpdateResult => ({
    status,
    from,
    to: snapshot.fromVersion,
    at: host.now().toISOString(),
    message,
    snapshotId: snapshot.id,
    ...extra,
  });
  if (from !== snapshot.fromVersion && !opts.codeDir) {
    return result("restore-failed", `Snapshot ${snapshot.id} was taken under ${snapshot.fromVersion}, and that code is no longer here; nothing was changed.`);
  }
  const busy = await waitForIdle(host, opts.waitForIdleMs ?? DEFAULT_WAIT_MS, opts.pollMs ?? DEFAULT_POLL_MS);
  if (busy.length > 0) {
    return result("busy", `Not restored, because ${busy.map((work) => work.label).join(" and ")}. Try again when it is done.`, { busy });
  }
  let switchedFrom: string | undefined;
  try {
    await host.holdAndStop();
    if (from !== snapshot.fromVersion && opts.codeDir) switchedFrom = await host.switchTo(opts.codeDir);
    await host.restore(snapshot);
    await host.release();
    const problems = await host.healthCheck();
    if (problems.length > 0) {
      return result("restore-failed", `Snapshot ${snapshot.id} was put back, but the health check fails: ${problems.join("; ")}.`, { problems });
    }
    return result("restored", `Restored the snapshot from ${snapshot.createdAt}; ${snapshot.fromVersion} runs on the data from then.`);
  } catch (error) {
    // Most failures come before the data is touched (a restore checks the
    // snapshot first), so the code goes back too. Once the store was
    // replaced, the snapshot's code stays: it matches the store.
    const partial = error instanceof Error && error.name === "PartialRestoreError";
    if (switchedFrom && !partial) await host.switchTo(switchedFrom).catch(() => undefined);
    await host.release().catch(() => undefined);
    return result("restore-failed", `The restore of snapshot ${snapshot.id} failed: ${describe(error)}`, { problems: [describe(error)] });
  }
}
