// What the dashboard's update card shows (#667): the running version, the
// newest on offer, the last result, and the snapshots a Restore can use.
import fs from "node:fs";
import { readAppVersion } from "../status/code-freshness.js";
import { fetchFeed, readReleaseKey } from "./feed.js";
import { planUpdate, type FetchedRelease, type UpdatePlan } from "./manifest.js";
import { serviceLayout, type ServiceLayout } from "./service-host.js";
import { listSnapshots } from "./snapshot.js";
import { readUpdateState, updateInFlight, type UpdateState } from "./state.js";

export interface UpdateOverview {
  running: string;
  /** The plan to the newest version on offer, null when up to date. */
  plan: UpdatePlan | null;
  /** Why the newest version is unknown, when the feed could not be read. */
  checkError: string | null;
  last: UpdateState | null;
  snapshots: Array<{ id: string; createdAt: string; expiresAt: string; fromVersion: string; toVersion: string }>;
  /** Updates run from the dashboard only on a service install (a `current` link under the service root). */
  canUpdate: boolean;
  /** An update or restore waits for the updater service, or is running now. */
  pending: boolean;
}

/** How long the card reuses a fetched feed, and a failed fetch, so /settings does not wait on the network every render. */
export const FEED_CACHE_MS = 10 * 60 * 1000;
const FEED_ERROR_CACHE_MS = 60 * 1000;
let feedCache: { key: string; at: number; releases?: FetchedRelease[]; error?: string } | null = null;

/** Fetches the feed, or reuses the last answer for the same feed and key. An injected `fetch` (tests) always fetches. */
async function cachedFeed(url: string, keyDir: string, fetchImpl: typeof fetch | undefined, now: number): Promise<FetchedRelease[]> {
  const cacheKey = `${url}\n${keyDir}`;
  const hit = fetchImpl ? null : feedCache;
  if (hit && hit.key === cacheKey && now - hit.at < (hit.error === undefined ? FEED_CACHE_MS : FEED_ERROR_CACHE_MS)) {
    if (hit.error !== undefined) throw new Error(hit.error);
    return hit.releases!;
  }
  try {
    const releases = await fetchFeed(url, readReleaseKey(keyDir), fetchImpl, 5000);
    if (!fetchImpl) feedCache = { key: cacheKey, at: now, releases };
    return releases;
  } catch (error) {
    if (!fetchImpl) feedCache = { key: cacheKey, at: now, error: error instanceof Error ? error.message : String(error) };
    throw error;
  }
}

function isServiceInstall(layout: ServiceLayout): boolean {
  try {
    return fs.lstatSync(layout.current).isSymbolicLink();
  } catch {
    return false;
  }
}

export async function loadUpdateOverview(opts: { layout?: ServiceLayout; fetch?: typeof fetch; now?: Date; running?: string } = {}): Promise<UpdateOverview> {
  const layout = opts.layout ?? serviceLayout();
  const running = opts.running ?? readAppVersion();
  const canUpdate = isServiceInstall(layout);
  let plan: UpdatePlan | null = null;
  let checkError: string | null = null;
  try {
    const keyDir = canUpdate ? fs.realpathSync(layout.current) : process.cwd();
    plan = planUpdate(running, await cachedFeed(layout.feedUrl, keyDir, opts.fetch, (opts.now ?? new Date()).getTime()));
  } catch (error) {
    checkError = error instanceof Error ? error.message : String(error);
  }
  const snapshots = listSnapshots(layout.location, opts.now)
    .filter((snapshot) => !snapshot.expired)
    .map(({ id, createdAt, expiresAt, fromVersion, toVersion }) => ({ id, createdAt, expiresAt, fromVersion, toVersion }));
  const last = readUpdateState(layout.location.dataDir);
  return { running, plan, checkError, last, snapshots, canUpdate, pending: updateInFlight(layout.root, last) };
}
