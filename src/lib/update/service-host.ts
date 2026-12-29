// The update host for a service install (deploy/systemd, #667).
//
// Layout under the service root (default /pantheon/state/gigradar):
//   current         a link to the code that runs; run.sh starts every program from it
//   releases/<ver>  each version, fetched and built beside the running copy
//   update.hold     while it exists, run.sh waits before starting any program
//
// Stopping is a signal to the dashboard and scheduler processes (found by
// their heartbeat rows); systemd starts them again (Restart=always) and they
// wait on the hold file until the code and data are in place. So the
// service account needs no rights over the units.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { peekRawConfig } from "../config/save.js";
import { closeDb, openIsolatedDb } from "../store/db.js";
import { profileDataDir } from "../store/path.js";
import { DEFAULT_PROFILE_ID } from "../store/profile-context.js";
import { listProcessInstances } from "../store/process-runtime.js";
import { findBusyWork } from "./busy.js";
import { fetchFeed, readReleaseKey } from "./feed.js";
import { checkDashboard, checkMcpTools, checkStore, guardedSettingsFingerprint } from "./health.js";
import { isReleaseVersion, type FetchedRelease, type UpdatePlan } from "./manifest.js";
import type { PreparedRelease, UpdateHost } from "./runner.js";
import { createSnapshot, pruneSnapshots, restoreSnapshot, type SnapshotListing, type SnapshotLocation } from "./snapshot.js";

export const DEFAULT_SERVICE_ROOT = "/pantheon/state/gigradar";
export const DEFAULT_RELEASE_FEED = "https://github.com/mdostal/gigradar/releases/latest/download/release-feed.json";
const READY_MARK = ".gigradar-release-ready";

/** A folder holding a built copy of `version`: a release the updater built, or a checkout built by `run.sh build`. */
export function isReadyCodeDir(dir: string, version: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version?: string };
    return pkg.version === version && (fs.existsSync(path.join(dir, READY_MARK)) || fs.existsSync(path.join(dir, ".next", "BUILD_ID")));
  } catch {
    return false;
  }
}
const HEARTBEAT_WINDOW_MS = 2 * 60 * 1000;
const STOP_TIMEOUT_MS = 60 * 1000;
const RESTART_TIMEOUT_MS = 90 * 1000;

export interface ServiceLayout {
  root: string;
  current: string;
  releases: string;
  holdFile: string;
  location: SnapshotLocation;
  dashboardPort: number;
  feedUrl: string;
  /** Where releases are cloned from. Default: the running checkout's `origin`. */
  releaseRepo?: string;
  retentionDays?: number;
}

export function serviceLayout(env: Record<string, string | undefined> = process.env): ServiceLayout {
  const root = env.GIGRADAR_SERVICE_ROOT?.trim() || DEFAULT_SERVICE_ROOT;
  // The install is updated as one: its state, request and snapshots sit in
  // the owner's data directory whichever search profile a tab has picked.
  const dataDir = profileDataDir(DEFAULT_PROFILE_ID);
  const retention = Number(env.GIGRADAR_SNAPSHOT_RETENTION_DAYS);
  return {
    root,
    current: path.join(root, "current"),
    releases: path.join(root, "releases"),
    holdFile: path.join(root, "update.hold"),
    location: { dataDir, dbPath: env.GIGRADAR_DB_PATH?.trim() || path.join(dataDir, "gigs.db") },
    dashboardPort: Number(env.GIGRADAR_DASHBOARD_PORT) || 3917,
    feedUrl: env.GIGRADAR_RELEASE_FEED?.trim() || DEFAULT_RELEASE_FEED,
    releaseRepo: env.GIGRADAR_RELEASE_REPO?.trim() || undefined,
    retentionDays: Number.isFinite(retention) && retention > 0 ? retention : undefined,
  };
}

/** Runs a program without a shell; resolves with stdout. */
export type Exec = (file: string, args: string[], opts: { cwd: string }) => Promise<string>;

const execFileAsync = promisify(execFile);
const defaultExec: Exec = async (file, args, opts) =>
  (await execFileAsync(file, args, { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024, env: process.env })).stdout;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The new copy's MCP server, started the way a client starts it, lists its tools. */
async function listToolsOverStdio(current: string): Promise<string[]> {
  const transport = new StdioClientTransport({
    command: "/bin/bash",
    args: [path.join(current, "deploy", "systemd", "run.sh"), "mcp"],
    env: process.env as Record<string, string>,
    stderr: "ignore",
  });
  const client = new Client({ name: "gigradar-update-check", version: "1" });
  try {
    await client.connect(transport, { timeout: 60_000 });
    return (await client.listTools(undefined, { timeout: 60_000 })).tools.map((tool) => tool.name);
  } finally {
    await client.close().catch(() => undefined);
  }
}

export interface ServiceHostDeps {
  exec?: Exec;
  fetch?: typeof fetch;
  listTools?: (current: string) => Promise<string[]>;
  alive?: (pid: number) => boolean;
  signal?: (pid: number) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export function createServiceHost(layout: ServiceLayout, deps: ServiceHostDeps = {}): UpdateHost & { pruneSnapshots(): string[] } {
  const exec = deps.exec ?? defaultExec;
  const alive = deps.alive ?? isAlive;
  const signal = deps.signal ?? ((pid: number) => process.kill(pid, "SIGTERM"));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => new Date());
  let releases: FetchedRelease[] = [];
  let expectedSchema = 0;
  let switchedAt: Date | null = null;
  let heldAt: Date | null = null;
  let stoppedScheduler = false;

  const running = () => fs.realpathSync(layout.current);
  const withDb = <T>(fn: (db: ReturnType<typeof openIsolatedDb>) => T): T => {
    const db = openIsolatedDb(layout.location.dbPath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const waitUntilStopped = async (pids: number[], what: string) => {
    const until = now().getTime() + STOP_TIMEOUT_MS;
    while (pids.some((pid) => alive(pid))) {
      if (now().getTime() >= until) throw new Error(`${what} did not stop within a minute`);
      await sleep(500);
    }
  };
  /** The scheduler has no page to ask; it counts as back once it signs in again after the stop. */
  const checkSchedulerBack = async (): Promise<string[]> => {
    if (!stoppedScheduler || !heldAt) return [];
    const since = heldAt.getTime();
    const until = now().getTime() + RESTART_TIMEOUT_MS;
    for (;;) {
      if (recentInstances().some((p) => p.role === "scheduler" && Date.parse(p.startedAt) >= since)) return [];
      if (now().getTime() >= until) return ["the scheduler did not start again"];
      await sleep(2000);
    }
  };
  const endSessions = async () => {
    const sessions = recentInstances().filter((p) => p.role === "mcp" && p.pid !== process.pid && alive(p.pid));
    for (const session of sessions) signal(session.pid);
    await waitUntilStopped(sessions.map((p) => p.pid), "an open agent session");
  };
  const recentInstances = () =>
    withDb((db) => listProcessInstances(new Date(now().getTime() - HEARTBEAT_WINDOW_MS).toISOString(), { db }));

  return {
    currentVersion() {
      return (JSON.parse(fs.readFileSync(path.join(running(), "package.json"), "utf8")) as { version: string }).version;
    },

    async fetchReleases() {
      releases = await fetchFeed(layout.feedUrl, readReleaseKey(running()), deps.fetch);
      return releases;
    },

    async prepare(version: string): Promise<PreparedRelease> {
      if (!fs.lstatSync(layout.current).isSymbolicLink()) {
        throw new Error(`${layout.current} is a folder, not a link. Move the checkout and link it (docs/updates.md).`);
      }
      // The folder is removed below, so it must be a plain version directly
      // under releases/, the way restoreSnapshot checks snapshot ids.
      const dir = path.join(layout.releases, version);
      if (!isReleaseVersion(version) || path.dirname(path.resolve(dir)) !== path.resolve(layout.releases)) {
        throw new Error(`not a release version: ${JSON.stringify(version)}`);
      }
      if (fs.existsSync(path.join(dir, READY_MARK))) return { version, dir };
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(layout.releases, { recursive: true });
      // From the upstream, not the running copy: a release folder's own
      // `origin` would point at the copy it came from, which never sees new tags.
      const upstream = layout.releaseRepo ?? (await exec("git", ["remote", "get-url", "origin"], { cwd: running() })).trim();
      if (!upstream) throw new Error("the running copy has no git origin to fetch releases from; set GIGRADAR_RELEASE_REPO");
      // Built where it will run: a Next.js build records its own folder.
      await exec("git", ["clone", "--quiet", "--depth", "1", "--branch", `v${version}`, upstream, dir], { cwd: layout.releases });
      await exec("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir });
      await exec("npm", ["run", "build"], { cwd: dir });
      fs.writeFileSync(path.join(dir, READY_MARK), `${now().toISOString()}\n`);
      return { version, dir };
    },

    findBusyWork() {
      return withDb((db) => findBusyWork({ db, now: now() }));
    },

    async snapshot(plan: UpdatePlan): Promise<SnapshotListing> {
      expectedSchema = plan.schemaVersion ?? 0;
      return createSnapshot(layout.location, { fromVersion: plan.current, toVersion: plan.target, retentionDays: layout.retentionDays, now: now() });
    },

    async restore(snapshot: SnapshotListing) {
      // MCP sessions keep the store open; replacing the file under them would
      // lose their writes or split the WAL. They end here, their clients
      // start new ones, and those wait at the hold.
      await endSessions();
      closeDb();
      const record = restoreSnapshot(layout.location, snapshot.id);
      expectedSchema = record.schema?.version ?? 0;
    },

    guardedSettings() {
      return guardedSettingsFingerprint(peekRawConfig());
    },

    async holdAndStop(opts: { endSessions?: boolean } = {}) {
      fs.writeFileSync(layout.holdFile, `${process.pid}\n`);
      heldAt = now();
      const programs = recentInstances().filter((p) => (p.role === "dashboard" || p.role === "scheduler") && p.launchMode === "service" && alive(p.pid));
      stoppedScheduler = stoppedScheduler || programs.some((p) => p.role === "scheduler");
      for (const program of programs) signal(program.pid);
      await waitUntilStopped(programs.map((p) => p.pid), "the dashboard or scheduler");
      if (opts.endSessions) await endSessions();
    },

    async switchTo(dir: string) {
      const previous = running();
      const next = `${layout.current}.next`;
      fs.rmSync(next, { force: true });
      fs.symlinkSync(dir, next);
      fs.renameSync(next, layout.current);
      switchedAt = now();
      return previous;
    },

    async release() {
      fs.rmSync(layout.holdFile, { force: true });
    },

    async healthCheck() {
      const dashboard = await checkDashboard({ port: layout.dashboardPort, fetch: deps.fetch, sleep, now: () => now().getTime() });
      // The dashboard opened the store by now, so its schema marks are written.
      const store = checkStore(layout.location.dbPath, expectedSchema);
      const mcp = await checkMcpTools(() => (deps.listTools ?? listToolsOverStdio)(layout.current));
      const scheduler = await checkSchedulerBack();
      return [...store, ...dashboard, ...mcp, ...scheduler];
    },

    staleSessions() {
      if (!switchedAt) return 0;
      const since = switchedAt.getTime();
      return recentInstances().filter((p) => p.role === "mcp" && Date.parse(p.startedAt) < since).length;
    },

    pruneSnapshots() {
      return pruneSnapshots(layout.location, now());
    },

    sleep,
    now,
  };
}
