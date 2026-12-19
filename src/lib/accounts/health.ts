// Accounts registry (PANT-1941): health per account, derived only from
// state gigradar already keeps -- the session file of each linked source,
// the last run of each linked tracker, the last scan that returned a gig
// from each linked source, and the last profile snapshot. Nothing is stored
// for health itself. Pure: the caller gathers the signals (see view.ts), so
// this file is safe to import from a client component and easy to test.

import type { AccountConfig } from "../types.js";
import { getPlatform } from "./platforms.js";
import type { TrackerRunOutcome } from "../store/tracker-runs.js";

export type SignalStatus = "ok" | "attention" | "stale" | "never" | "not-applicable";

export type SignalKind = "session" | "tracker-sync" | "source-scan" | "profile-snapshot";

export interface HealthSignal {
  kind: SignalKind;
  /** The source or tracker id the signal is about; absent for the profile snapshot. */
  subject?: string;
  status: SignalStatus;
  /** When the signal last changed (ISO), or null. */
  at: string | null;
  detail: string;
}

export type AccountOverall = "healthy" | "attention" | "unknown";

export interface AccountHealth {
  accountId: string;
  overall: AccountOverall;
  signals: HealthSignal[];
}

export interface SessionSignalInput {
  readiness: "no-login-needed" | "connected" | "needs-login";
  /** Epoch ms of the earliest tracked expiry (cookie or vault), or null. */
  expiresAt: number | null;
}

export interface TrackerSignalInput {
  last: { ranAt: string; outcome: TrackerRunOutcome; error?: string | null };
  lastOk: { ranAt: string } | null;
}

export interface HealthInputs {
  now: Date;
  /** Configured sources, raw (id and enabled flag only are read). */
  sources: readonly { id: string; enabled: boolean }[];
  /** Registered trackers whose source is configured: id -> source id. */
  activeTrackers: ReadonlyMap<string, string>;
  sessions: ReadonlyMap<string, SessionSignalInput>;
  trackerRuns: ReadonlyMap<string, TrackerSignalInput>;
  /** Source id -> MAX(last_seen) of its gigs. */
  lastSeen: ReadonlyMap<string, string>;
  /** Account id -> time of the last profile snapshot. Empty until profile snapshots exist. */
  profileSnapshots: ReadonlyMap<string, string>;
  trackerStaleAfterHours: number;
  scanStaleAfterHours: number;
  profileSnapshotStaleAfterDays: number;
  /** A session expiring within this many hours needs attention. */
  sessionExpiryWarnHours: number;
}

export const DEFAULT_HEALTH_THRESHOLDS = {
  trackerStaleAfterHours: 36,
  scanStaleAfterHours: 72,
  profileSnapshotStaleAfterDays: 30,
  sessionExpiryWarnHours: 72,
} as const;

/** Linked source ids: the account's own list, else the configured sources its platform descriptor lists. */
export function linkedSourceIds(account: AccountConfig, configuredSourceIds: readonly string[]): string[] {
  if (account.sourceIds) return [...account.sourceIds];
  const platform = getPlatform(account.platform);
  const claimed = platform ? platform.sourceIds : [account.platform];
  return configuredSourceIds.filter((id) => claimed.includes(id));
}

/** Linked tracker ids: the account's own list, else the active trackers its platform descriptor lists. */
export function linkedTrackerIds(account: AccountConfig, activeTrackerIds: readonly string[]): string[] {
  if (account.trackerIds) return [...account.trackerIds];
  const platform = getPlatform(account.platform);
  const claimed = platform ? platform.trackerIds : [account.platform];
  return activeTrackerIds.filter((id) => claimed.includes(id));
}

const HOUR = 3_600_000;

function ageHours(iso: string, now: Date): number {
  return (now.getTime() - Date.parse(iso)) / HOUR;
}

function sessionSignal(sourceId: string, inputs: HealthInputs): HealthSignal {
  const source = inputs.sources.find((s) => s.id === sourceId);
  if (!source) return { kind: "session", subject: sourceId, status: "attention", at: null, detail: `Source "${sourceId}" is not configured.` };
  if (!source.enabled) return { kind: "session", subject: sourceId, status: "not-applicable", at: null, detail: "Source is disabled." };
  const session = inputs.sessions.get(sourceId);
  if (!session) return { kind: "session", subject: sourceId, status: "never", at: null, detail: "Session not checked." };
  if (session.readiness === "no-login-needed") {
    return { kind: "session", subject: sourceId, status: "not-applicable", at: null, detail: "No sign-in needed." };
  }
  if (session.readiness === "needs-login") {
    return { kind: "session", subject: sourceId, status: "attention", at: null, detail: "Needs sign-in: no saved session." };
  }
  if (session.expiresAt !== null) {
    const at = new Date(session.expiresAt).toISOString();
    const hoursLeft = (session.expiresAt - inputs.now.getTime()) / HOUR;
    if (hoursLeft <= 0) return { kind: "session", subject: sourceId, status: "attention", at, detail: "Saved session has expired." };
    if (hoursLeft <= inputs.sessionExpiryWarnHours) {
      return { kind: "session", subject: sourceId, status: "attention", at, detail: `Saved session expires in ${Math.ceil(hoursLeft)} h.` };
    }
    return { kind: "session", subject: sourceId, status: "ok", at, detail: "Signed in." };
  }
  return { kind: "session", subject: sourceId, status: "ok", at: null, detail: "Signed in." };
}

function trackerSignal(trackerId: string, inputs: HealthInputs): HealthSignal {
  if (!inputs.activeTrackers.has(trackerId)) {
    return { kind: "tracker-sync", subject: trackerId, status: "not-applicable", at: null, detail: "Tracker is not active (its source is not configured)." };
  }
  const run = inputs.trackerRuns.get(trackerId);
  if (!run) return { kind: "tracker-sync", subject: trackerId, status: "never", at: null, detail: "Never synced." };
  const { last, lastOk } = run;
  if (last.outcome === "needs-sign-in") return { kind: "tracker-sync", subject: trackerId, status: "attention", at: last.ranAt, detail: "Last sync needs sign-in." };
  if (last.outcome === "needs-human") return { kind: "tracker-sync", subject: trackerId, status: "attention", at: last.ranAt, detail: "Last sync needs a person (a check page or prompt)." };
  if (last.outcome === "parse-failed") return { kind: "tracker-sync", subject: trackerId, status: "attention", at: last.ranAt, detail: "Last sync could not read the page (the board may have changed its layout)." };
  if (last.outcome === "failed") return { kind: "tracker-sync", subject: trackerId, status: "attention", at: last.ranAt, detail: "Last sync failed." };
  const okAt = lastOk?.ranAt ?? last.ranAt;
  if (ageHours(okAt, inputs.now) > inputs.trackerStaleAfterHours) {
    return { kind: "tracker-sync", subject: trackerId, status: "stale", at: okAt, detail: `No sync in ${inputs.trackerStaleAfterHours} h.` };
  }
  return { kind: "tracker-sync", subject: trackerId, status: "ok", at: okAt, detail: last.outcome === "partial" ? "Synced, some rows left unread." : "Synced." };
}

function scanSignal(sourceId: string, inputs: HealthInputs): HealthSignal {
  const source = inputs.sources.find((s) => s.id === sourceId);
  if (source && !source.enabled) return { kind: "source-scan", subject: sourceId, status: "not-applicable", at: null, detail: "Source is disabled." };
  const at = inputs.lastSeen.get(sourceId) ?? null;
  if (!at) return { kind: "source-scan", subject: sourceId, status: "never", at: null, detail: "No scan has returned a gig yet." };
  if (ageHours(at, inputs.now) > inputs.scanStaleAfterHours) {
    return { kind: "source-scan", subject: sourceId, status: "stale", at, detail: `No gig returned in ${inputs.scanStaleAfterHours} h.` };
  }
  return { kind: "source-scan", subject: sourceId, status: "ok", at, detail: "Returning gigs." };
}

function profileSignal(accountId: string, inputs: HealthInputs): HealthSignal {
  const at = inputs.profileSnapshots.get(accountId) ?? null;
  if (!at) return { kind: "profile-snapshot", status: "never", at: null, detail: "No profile snapshot yet." };
  if (ageHours(at, inputs.now) > inputs.profileSnapshotStaleAfterDays * 24) {
    return { kind: "profile-snapshot", status: "stale", at, detail: `No snapshot in ${inputs.profileSnapshotStaleAfterDays} days.` };
  }
  return { kind: "profile-snapshot", status: "ok", at, detail: "Snapshot is recent." };
}

/** Health of one account. `attention` when any signal needs attention or is stale; `unknown` when nothing has reported yet. */
export function accountHealth(account: AccountConfig, inputs: HealthInputs): AccountHealth {
  const sourceIds = linkedSourceIds(account, inputs.sources.map((s) => s.id));
  const trackerIds = linkedTrackerIds(account, [...inputs.activeTrackers.keys()]);
  const signals: HealthSignal[] = [
    ...sourceIds.map((id) => sessionSignal(id, inputs)),
    ...trackerIds.map((id) => trackerSignal(id, inputs)),
    ...sourceIds.map((id) => scanSignal(id, inputs)),
    profileSignal(account.id, inputs),
  ];
  const overall: AccountOverall = signals.some((s) => s.status === "attention" || s.status === "stale")
    ? "attention"
    : signals.some((s) => s.status === "ok")
      ? "healthy"
      : "unknown";
  return { accountId: account.id, overall, signals };
}
