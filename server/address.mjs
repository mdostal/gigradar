// Where this install's dashboard is (PANT-4783).
//
// GigRadar follows the local-names contract (mdostal/vulcan
// docs/local-names.md): the system picks the port and the dashboard opens at
// http://gigradar.localhost. This file owns the one state file that goes
// with it, `local-address.json` in the install's data directory, and the
// lookup every other process uses instead of assuming a port.
//
// Plain JavaScript with no packages: server/start.mjs runs it inside the
// packaged app, which has no tsx, and scripts/update.sh runs it with node.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addressFor, pidAlive, readEntry } from "../vendor/local-names/registry.mjs";

export const APP_NAME = "gigradar";
export const STATE_FILE = "local-address.json";

/**
 * One server of this install. `name` is null when no name could be taken.
 * `started` is when it wrote this, in milliseconds.
 * @typedef {{ name: string | null, id: string | null, dir: string, url: string, pid: number, started?: number }} Run
 * @typedef {{ schema: 1, appId?: string, name?: string, runs?: Run[], oldAddress?: { port: number, until: string } | null, signInPort?: number | null }} AddressState
 * @typedef {{ url: string, direct: string, named: boolean, name: string | null, pid: number }} DashboardAddress
 */

/**
 * The same directory as getInstallDataDir() in src/lib/store/path.ts, which
 * cannot be imported here (TypeScript); a test checks that they agree.
 * @param {Record<string, string | undefined>} [env]
 */
export function installDataDir(env = process.env) {
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return path.join(xdg, APP_NAME);
  if (process.platform === "win32") {
    return path.join(env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local"), APP_NAME);
  }
  return path.join(os.homedir(), ".local", "share", APP_NAME);
}

/**
 * The saved state, or null when there is none (or it cannot be read).
 * @param {string} dataDir
 * @returns {AddressState | null}
 */
export function readState(dataDir) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, STATE_FILE), "utf8"));
    return state && typeof state === "object" && state.schema === 1 ? state : null;
  } catch {
    return null;
  }
}

/**
 * Written to a temporary file and renamed, so a reader never sees half a file.
 * @param {string} dataDir
 * @param {AddressState} state
 */
export function writeState(dataDir, state) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, STATE_FILE);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temp, file);
}

/**
 * @param {Run} run
 * @param {Run[]} runs every run of this install, `run` included
 */
function liveRun(run, runs) {
  if (!run || !pidAlive(run.pid)) return null;
  const unnamed = { url: run.url, direct: run.url, named: false, name: null, pid: run.pid };
  const entry = run.name ? readEntry(run.name, { dir: run.dir }) : null;
  // Checked first, because it is the only proof that needs no clock.
  // The address as well as the id: an install keeps its id between runs.
  if (run.name && entry && entry.id === run.id && entry.url === run.url) {
    return { ...addressFor(entry, { dir: run.dir }), name: run.name, pid: run.pid };
  }
  // Written before the computer started: another program has this pid now.
  if (run.started && run.started < Date.now() - os.uptime() * 1000 - 60_000) return null;
  // Linux clears the names folder at logout while the server may keep running.
  // It has lost its name then, and still answers at its direct address.
  // A later server of this install may have taken the free name since.
  if (!entry || runs.some((other) => other?.id === entry.id && other.url === entry.url)) return unnamed;
  // Another program has the name now, and this pid was reused.
  return null;
}

/**
 * Where the dashboard of this install answers right now, or null when none
 * is running. It reads files only; probe the address to know it is healthy.
 * @param {Record<string, string | undefined>} [env]
 * @returns {DashboardAddress | null}
 */
export function dashboardAddress(env = process.env) {
  const runs = readState(installDataDir(env))?.runs;
  if (!Array.isArray(runs)) return null;
  for (const run of [...runs].reverse()) {
    const live = liveRun(run, runs);
    if (live) return live;
  }
  return null;
}

/**
 * Remove runs whose process is gone.
 * @param {Run[] | undefined} runs
 * @returns {Run[]}
 */
export function liveRuns(runs) {
  return Array.isArray(runs) ? runs.filter((run) => liveRun(run, runs)) : [];
}

/**
 * How this install introduces itself to another app on this computer: its own
 * entry in the list of running apps, or null when it is not on that list.
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ id: string, name: string, version: string | null } | null}
 */
export function ownEntry(env = process.env) {
  const state = readState(installDataDir(env));
  const runs = liveRuns(state?.runs);
  const run = runs.find((r) => r.name && r.id === state?.appId) ?? runs.find((r) => r.name && r.pid === process.pid);
  const entry = run?.name ? readEntry(run.name, { dir: run.dir }) : null;
  if (!run || !entry || entry.id !== run.id || entry.url !== run.url) return null;
  return { id: entry.id, name: entry.name, version: typeof entry.version === "string" ? entry.version : null };
}

// `node server/address.mjs [url|direct|pid|pids]`: for shell scripts. `pids` is
// every running server of this install, one a line; the others are about the
// latest. Exits 1 when no dashboard of this install is running.
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const address = dashboardAddress();
  const field = process.argv[2] ?? "url";
  if (!address || !["url", "direct", "pid", "pids"].includes(field)) process.exit(1);
  if (field === "pids") console.log(liveRuns(readState(installDataDir())?.runs).map((run) => run.pid).join("\n"));
  else console.log(address[/** @type {"url" | "direct" | "pid"} */ (field)]);
}
