// Store side of board health (#506): the agent-attested T3-tab visit and
// the readers getBoardHealth() runs over. A visit is a `source_runs` row
// with outcome `ok` and `attested_by = 'agent'`; it carries only URLs the
// agent gave (host-checked against the platform, length-capped) and a
// listing count, never page text.
import { getPlatform, platformForSource, type PlatformDescriptor } from "../accounts/platforms.js";
import { findDuplicateApplication } from "../apply/dedupe.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { listSourceRuns, recordSourceRun } from "../store/source-runs.js";
import { platformVisitSourceId, type BoardHealthReaders } from "./board-health.js";

export const MAX_VISIT_URL_LENGTH = 4000;

export interface BoardVisitInput {
  sourceId?: string;
  platformId?: string;
  tabUrl?: string;
  listingsSeen?: number;
  lastListingUrl?: string;
  at?: string;
}

function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** Hosts a platform is known to live on: its home, sign-in page and every listed page. */
export function platformHosts(platform: PlatformDescriptor): Set<string> {
  const urls = [
    platform.home,
    platform.signInUrl,
    ...platform.profilePages.map((p) => p.url),
    ...platform.programPages.map((p) => p.url),
    ...platform.notificationPages.map((p) => p.url),
    ...(platform.changelogPages ?? []).map((p) => p.url),
  ];
  return new Set(urls.flatMap((url) => (url ? [hostOf(url)].filter((h): h is string => h !== null) : [])));
}

function onPlatform(host: string, hosts: Set<string>): boolean {
  for (const known of hosts) if (host === known || host.endsWith(`.${known}`)) return true;
  return false;
}

function checkedUrl(name: string, url: string): string {
  if (url.length > MAX_VISIT_URL_LENGTH) throw new Error(`${name} is longer than ${MAX_VISIT_URL_LENGTH} characters.`);
  if (hostOf(url) === null) throw new Error(`${name} must be an http(s) URL.`);
  return url;
}

/**
 * Records that an agent worked a board in the visible T3 tab. Refused
 * without `tabUrl` or `listingsSeen`, for an unknown source or platform, or
 * when the tab is not on the platform's hosts. Returns the row id.
 */
export function recordBoardWorked(input: BoardVisitInput, opts: DbOption = {}): { id: number; sourceId: string; platformId: string } {
  if ((input.sourceId === undefined) === (input.platformId === undefined)) {
    throw new Error("Give exactly one of sourceId or platformId.");
  }
  if (!input.tabUrl) throw new Error("tabUrl is required: the T3 tab the board was worked in.");
  if (input.listingsSeen === undefined || !Number.isInteger(input.listingsSeen) || input.listingsSeen < 0) {
    throw new Error("listingsSeen is required: how many listings the visit read.");
  }
  let platform: PlatformDescriptor | undefined;
  if (input.platformId !== undefined) platform = getPlatform(input.platformId);
  else platform = platformForSource(input.sourceId!);
  if (!platform) throw new Error(`Unknown platform "${input.platformId}".`);

  const tabUrl = checkedUrl("tabUrl", input.tabUrl);
  const lastListingUrl = input.lastListingUrl === undefined ? null : checkedUrl("lastListingUrl", input.lastListingUrl);
  const hosts = platformHosts(platform);
  if (!onPlatform(hostOf(tabUrl)!, hosts)) {
    throw new Error(`tabUrl is not on ${platform.label}${hosts.size ? ` (${[...hosts].join(", ")})` : ": no host is known for it"}.`);
  }

  const sourceId = input.sourceId ?? platformVisitSourceId(platform.id);
  const id = recordSourceRun({
    sourceId,
    outcome: "ok",
    attestedBy: "agent",
    tabUrl,
    listingsSeen: input.listingsSeen,
    lastListingUrl,
    ranAt: input.at,
  }, opts);
  return { id, sourceId, platformId: platform.id };
}

/** The readers getBoardHealth() runs over, backed by the store. Read-only. */
export function storeBoardHealthReaders(opts: DbOption & { now?: string; levels?: { id: string; label: string }[] } = {}): BoardHealthReaders {
  const db = opts.db ?? getDb();
  const placeholders = (ids: readonly string[]) => ids.map(() => "?").join(", ");
  return {
    runs: (sourceIds, since, until) => listSourceRuns({ sourceIds, since, until }, { db }),
    hasAnyRun: (sourceIds) =>
      sourceIds.length > 0 &&
      db.prepare(`SELECT 1 FROM source_runs WHERE source_id IN (${placeholders(sourceIds)}) LIMIT 1`).get(...sourceIds) !== undefined,
    openCoverage: (sourceIds) => {
      if (sourceIds.length === 0) return 0;
      const levels = opts.levels ?? [];
      const ids = levels.map(l => l.id);
      const predicate = ids.length ? `priority_level IN (${placeholders(ids)})` : "tier = 'green'";
      const gigs = db.prepare(
        `SELECT priority_level, key, company, title, url, apply_url FROM gigs
         WHERE source_id IN (${placeholders(sourceIds)}) AND status = 'new' AND unavailable_since IS NULL AND ${predicate}`,
      ).all(...sourceIds, ...ids) as unknown as { priority_level: string | null; key: string; company: string | null; title: string; url: string; apply_url: string | null }[];
      const open = gigs.filter((g) =>
        findDuplicateApplication({ gigKey: g.key, company: g.company, role: g.title, urls: [g.url, g.apply_url] }, { db, now: opts.now }) === null,
      );
      if (!levels.length) return open.length;
      const counts = new Map<string, number>();
      for (const g of open) {
        if (g.priority_level) counts.set(g.priority_level, (counts.get(g.priority_level) ?? 0) + 1);
      }
      return levels.map(({ id, label }) => ({ label, count: counts.get(id) ?? 0 }));
    },
    applied: (sourceIds, since, until) => {
      if (sourceIds.length === 0) return 0;
      const row = db.prepare(
        `SELECT COUNT(*) AS n FROM applications JOIN gigs ON gigs.key = applications.gig_key
         WHERE gigs.source_id IN (${placeholders(sourceIds)}) AND applications.submitted_at >= ? AND applications.submitted_at < ?`,
      ).get(...sourceIds, since, until) as { n: number };
      return Number(row.n);
    },
  };
}
