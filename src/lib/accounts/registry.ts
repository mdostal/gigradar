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
import type { AccountConfig, AccountSignInMethod, SourceConfig } from "../types.js";
import {
  accountHealth,
  DEFAULT_HEALTH_THRESHOLDS,
  linkedSourceIds,
  type AccountHealth,
  type SessionSignalInput,
  type TrackerSignalInput,
} from "./health.js";
import { missingAccountOffers, type AccountOffer } from "./offers.js";
import { WORKDAY_PLATFORM } from "./ats.js";
import { getPlatform, listPlatforms, unverifiedEntries, type PlatformDescriptor, type UnverifiedCatalogueEntry } from "./platforms.js";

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

export function rawSources(raw: Record<string, unknown>): SourceConfig[] {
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

/** One short row per account: what `list_accounts` returns by default. */
export interface AccountSummaryRow {
  id: string;
  platform: string;
  /** The sign-in method label only, never the reference. */
  signIn?: AccountSignInMethod;
  health: AccountHealth["overall"];
}

export interface AccountsSummary {
  accounts: AccountSummaryRow[];
  invalid: { index: number; error: string }[];
  /** Platforms a source or tracker reads but no account covers, without the suggested entries. */
  offers: { platform: string; label: string }[];
  /**
   * PANT-3192: catalogue addresses and origins not seen live, for the
   * platforms the owner has accounts on. They are allowed; this says which.
   */
  unverified: UnverifiedCatalogueEntry[];
}

/**
 * The short form of the registry (#557): one row per account and the
 * offers by platform. The full view (every entry and platform descriptor)
 * runs past 100K characters, too much for an agent's context.
 */
export function summarizeAccounts(view: AccountsView): AccountsSummary {
  const health = new Map(view.health.map((h) => [h.accountId, h.overall]));
  return {
    accounts: view.accounts.map((a) => ({
      id: a.id,
      platform: a.platform,
      ...(a.signIn ? { signIn: a.signIn.method } : {}),
      health: health.get(a.id) ?? "unknown",
    })),
    invalid: view.invalid,
    offers: view.offers.map((o) => ({ platform: o.platform, label: o.label })),
    unverified: [...new Set(view.accounts.map((a) => a.platform))].flatMap((id) => {
      const p = view.platforms.find((d) => d.id === id) ?? getPlatform(id);
      return p ? unverifiedEntries(p) : [];
    }),
  };
}

export interface AccountDetail {
  account: AccountConfig;
  health: AccountHealth | null;
  programs: ObservedProgramState[];
  /** The descriptor of the account's platform, or null for a platform gigradar does not know. */
  platform: PlatformDescriptor | null;
}

/** Everything the registry knows about one account, or undefined for an unknown id. */
export function accountDetail(view: AccountsView, id: string): AccountDetail | undefined {
  const account = view.accounts.find((a) => a.id === id);
  if (!account) return undefined;
  return {
    account,
    health: view.health.find((h) => h.accountId === id) ?? null,
    programs: view.programStates.find((p) => p.accountId === id)?.programs ?? [],
    platform: view.platforms.find((p) => p.id === account.platform) ?? getPlatform(account.platform) ?? null,
  };
}

export type AccountWrite = { ok: true; accounts: AccountConfig[] } | { ok: false; error: string };

/**
 * Adds `account`, or replaces the entry with the same id. Invalid entries
 * already in the file are kept verbatim, so a write never drops a hand edit
 * (saveConfig() then reports them). Workday has one shape: a single entry
 * whose `tenants` lists every employer tenant, so a second Workday entry
 * under another id is refused with the id to extend instead.
 */
export function upsertAccount(account: AccountConfig, raw: Record<string, unknown> = readRawConfig()): AccountWrite {
  const parsed = AccountConfigSchema.safeParse(account);
  if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
  const list = Array.isArray(raw.accounts) ? [...raw.accounts] : [];
  if (parsed.data.platform === WORKDAY_PLATFORM) {
    const other = list.find((a): a is { id: string } =>
      typeof a === "object" && a !== null && (a as { platform?: unknown }).platform === WORKDAY_PLATFORM && (a as { id?: unknown }).id !== account.id
      && typeof (a as { id?: unknown }).id === "string");
    if (other) {
      return { ok: false, error: `Workday uses one account entry with a tenants list: add the tenant to "${other.id}" instead of creating "${account.id}".` };
    }
  }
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
