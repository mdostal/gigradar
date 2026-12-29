// What the dashboard's update card shows (#667): the running version, the
// newest on offer, the last result, and the snapshots a Restore can use.
import fs from "node:fs";
import { readAppVersion } from "../status/code-freshness.js";
import { fetchFeed, readReleaseKey } from "./feed.js";
import { planUpdate, type UpdatePlan } from "./manifest.js";
import { serviceLayout, type ServiceLayout } from "./service-host.js";
import { listSnapshots } from "./snapshot.js";
import { readUpdateState, type UpdateState } from "./state.js";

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
  /** An update or restore is waiting for the updater service to pick it up. */
  pending: boolean;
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
    const key = canUpdate ? readReleaseKey(fs.realpathSync(layout.current)) : readReleaseKey(process.cwd());
    plan = planUpdate(running, await fetchFeed(layout.feedUrl, key, opts.fetch, 5000));
  } catch (error) {
    checkError = error instanceof Error ? error.message : String(error);
  }
  const snapshots = listSnapshots(layout.location, opts.now)
    .filter((snapshot) => !snapshot.expired)
    .map(({ id, createdAt, expiresAt, fromVersion, toVersion }) => ({ id, createdAt, expiresAt, fromVersion, toVersion }));
  return {
    running,
    plan,
    checkError,
    last: readUpdateState(layout.location.dataDir),
    snapshots,
    canUpdate,
    pending: fs.existsSync(`${layout.root}/update-request.json`),
  };
}
