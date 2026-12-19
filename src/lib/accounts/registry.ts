// Accounts registry (PANT-1941): server-side reads and writes. Every read
// here works on the RAW config (readRawConfig()), never loadConfig(): an
// account's `signIn.credentialRef` stays a reference ("env:" or "pantheon:") and a
// source's settings are never resolved here (inspectSession() reads a
// session file and returns only readiness and expiry). Writes go through
// saveConfig(), so ConfigSchema validates every change.

import { z } from "zod";

import { inspectSession } from "../auth/session-readiness.js";
import { AccountConfigSchema } from "../config/schema.js";
import { readRawConfig, saveConfig } from "../config/save.js";
import { lastSeenBySource, type DbOption } from "../store/gigs.js";
import { observedProgramStates, type ObservedProgramState } from "../store/platform-watch.js";
import { latestProfileSnapshotTimes } from "../store/profile-snapshots.js";
import { latestTrackerRuns } from "../store/tracker-runs.js";
import { registerAllTrackers } from "../trackers/register-all.js";
import { listTrackers, trackerSourceId } from "../trackers/tracker.js";
import type { AccountConfig, SourceConfig } from "../types.js";
import {
  accountHealth,
  DEFAULT_HEALTH_THRESHOLDS,
  linkedSourceIds,
  type AccountHealth,
  type SessionSignalInput,
  type TrackerSignalInput,
} from "./health.js";
import { missingAccountOffers, type AccountOffer } from "./offers.js";
import { listPlatforms, type PlatformDescriptor } from "./platforms.js";

export interface AccountsView {
  /** The raw account entries, exactly as stored. */
  accounts: AccountConfig[];
  /** Entries that failed validation, by position, so a hand edit is not silently hidden. */
  invalid: { index: number; error: string }[];
  health: AccountHealth[];
  programStates: { accountId: string; programs: ObservedProgramState[] }[];
  offers: AccountOffer[];
  platforms: PlatformDescriptor[];
}

export interface AccountsViewOptions extends DbOption {
  now?: Date;
  /** Account id -> last profile snapshot time override. */
  profileSnapshots?: ReadonlyMap<string, string>;
  /** Test seam for the session check. */
  inspect?: (cfg: SourceConfig) => Promise<{ readiness: SessionSignalInput["readiness"]; cookieExpiry: number | null; vaultExpiry: number | null }>;
  /** Test seam: the registered trackers (id and source id). Defaults to every registered tracker. */
  trackers?: readonly { id: string; sourceId: string }[];
}

/** The raw `accounts` array, entry by entry: valid entries and the positions of invalid ones. */
export function parseAccounts(raw: Record<string, unknown>): { accounts: AccountConfig[]; invalid: { index: number; error: string }[] } {
  const list = Array.isArray(raw.accounts) ? raw.accounts : [];
  const accounts: AccountConfig[] = [];
  const invalid: { index: number; error: string }[] = [];
  list.forEach((entry, index) => {
    const parsed = AccountConfigSchema.safeParse(entry);
    if (parsed.success) accounts.push(parsed.data);
    else invalid.push({ index, error: parsed.error.issues.map((i) => `${i.path.join(".") || "(entry)"}: ${i.message}`).join("; ") });
  });
  return { accounts, invalid };
}

function rawSources(raw: Record<string, unknown>): SourceConfig[] {
  const list = Array.isArray(raw.sources) ? raw.sources : [];
  return list.filter((s): s is SourceConfig =>
    typeof s === "object" && s !== null && typeof (s as SourceConfig).id === "string")
    .map((s) => ({ ...s, enabled: s.enabled !== false }));
}

/** Registered trackers whose source is configured: tracker id -> source id. */
export function activeTrackers(sources: readonly SourceConfig[], trackers?: readonly { id: string; sourceId: string }[]): Map<string, string> {
  const all = trackers ?? (registerAllTrackers(), listTrackers().map((t) => ({ id: t.id, sourceId: trackerSourceId(t) })));
  const configured = new Set(sources.map((s) => s.id));
  return new Map(all.filter((t) => configured.has(t.sourceId)).map((t) => [t.id, t.sourceId]));
}

/**
 * Everything the accounts page and `list_accounts` show, from the raw
 * config document `raw` (readRawConfig()). Session checks run one source at
 * a time, only for enabled sources an account links.
 */
export async function loadAccountsView(raw: Record<string, unknown>, opts: AccountsViewOptions = {}): Promise<AccountsView> {
  const now = opts.now ?? new Date();
  const { accounts, invalid } = parseAccounts(raw);
  const sources = rawSources(raw);
  const trackers = activeTrackers(sources, opts.trackers);
  const inspect = opts.inspect ?? inspectSession;

  const sessions = new Map<string, SessionSignalInput>();
  const linked = new Set(accounts.flatMap((a) => linkedSourceIds(a, sources.map((s) => s.id))));
  for (const source of sources) {
    if (!source.enabled || !linked.has(source.id)) continue;
    const s = await inspect(source);
    const deadlines = [s.cookieExpiry, s.vaultExpiry].filter((d): d is number => d !== null);
    sessions.set(source.id, { readiness: s.readiness, expiresAt: deadlines.length ? Math.min(...deadlines) : null });
  }

  const trackerRuns = new Map<string, TrackerSignalInput>(
    latestTrackerRuns({ db: opts.db }).map((r) => [r.trackerId, { last: r.last, lastOk: r.lastOk }]),
  );
  const staleHours = typeof raw.trackerStaleAfterHours === "number" && raw.trackerStaleAfterHours > 0
    ? raw.trackerStaleAfterHours
    : DEFAULT_HEALTH_THRESHOLDS.trackerStaleAfterHours;

  const inputs = {
    now,
    sources: sources.map((s) => ({ id: s.id, enabled: s.enabled })),
    activeTrackers: trackers,
    sessions,
    trackerRuns,
    lastSeen: lastSeenBySource({ db: opts.db }),
    profileSnapshots: opts.profileSnapshots ?? latestProfileSnapshotTimes({ db: opts.db }),
    ...DEFAULT_HEALTH_THRESHOLDS,
    trackerStaleAfterHours: staleHours,
  };

  return {
    accounts,
    invalid,
    health: accounts.map((a) => accountHealth(a, inputs)),
    programStates: accounts.map((account) => ({ accountId: account.id, programs: observedProgramStates(account, opts) })),
    offers: missingAccountOffers(accounts, inputs.sources, trackers),
    platforms: listPlatforms(),
  };
}

export type AccountWrite = { ok: true; accounts: AccountConfig[] } | { ok: false; error: string };

/**
 * Adds `account`, or replaces the entry with the same id. Invalid entries
 * already in the file are kept verbatim, so a write never drops a hand edit
 * (saveConfig() then reports them).
 */
export function upsertAccount(account: AccountConfig, raw: Record<string, unknown> = readRawConfig()): AccountWrite {
  const parsed = AccountConfigSchema.safeParse(account);
  if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
  const list = Array.isArray(raw.accounts) ? [...raw.accounts] : [];
  const at = list.findIndex((a) => typeof a === "object" && a !== null && (a as { id?: unknown }).id === account.id);
  if (at >= 0) list[at] = parsed.data;
  else list.push(parsed.data);
  return writeAccounts(list);
}

/**
 * Removes the entry with `id`. Removing an id that is not there writes
 * nothing and reports `removed: false`, so a retry is harmless and a typo
 * is still visible.
 */
export function removeAccount(id: string, raw: Record<string, unknown> = readRawConfig()): AccountWrite & { removed?: boolean } {
  const list = Array.isArray(raw.accounts) ? raw.accounts : [];
  const next = list.filter((a) => !(typeof a === "object" && a !== null && (a as { id?: unknown }).id === id));
  if (next.length === list.length) return { ok: true, accounts: parseAccounts(raw).accounts, removed: false };
  const written = writeAccounts(next);
  return written.ok ? { ...written, removed: true } : written;
}

function writeAccounts(list: unknown[]): AccountWrite {
  const result = saveConfig({ accounts: list });
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, accounts: result.data.accounts ?? [] };
}
