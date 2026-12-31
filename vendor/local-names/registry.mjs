// The list of running apps (vulcan#134, PANT-4425). Every app that follows the
// local-names standard (docs/local-names.md) writes one small JSON file here
// when it starts and removes it when it stops. The front door
// (lib/local-names/front-door.mjs) reads the folder to turn `<name>.localhost`
// into the app's loopback address.
//
// The folder is per user and readable by the owner only (0700, files 0600).
// An entry holds no keys and nothing about the owner: id, name, version,
// address, process, health path and where to ask for a connection. An entry
// whose process is gone is stale: it is ignored, and the next claim of its name
// removes it. So is one whose process is alive but more than 30 s old and whose
// health check fails twice, 1 s apart: the system gave a crashed app's pid to
// another program (contract rule G3, docs/local-names.md section 3).
//
// Zero dependencies on purpose: products copy or import this file, and the
// format is the contract, so an app in another language writes the same file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

export const SCHEMA = 1;
/** The file the front door writes about itself; never an app name (it has a dot). */
export const FRONT_DOOR_FILE = 'front-door.state.json';
/** A name is one DNS label, lowercase, so `<name>.localhost` is a valid host. */
export const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Names the front door keeps for itself. */
export const RESERVED_NAMES = new Set(['localhost', 'www', 'front-door']);
/** How an app that opts in to tailnet names knows its user (section 9). */
export const TAILNET_MODES = ['own-sign-in', 'identity'];

/** An entry younger than this is still starting: a failed health check does not make it stale. */
export const STALE_AGE_MS = 30_000;
/** Time between the two health checks that make an old entry stale. */
export const STALE_GAP_MS = 1000;

export class NameTakenError extends Error {
  constructor(name, holder) {
    super(
      `the name "${name}" is already used by a running app` +
        (holder ? ` (${holder.id || 'unknown id'}, process ${holder.pid})` : '') +
        '; pick another name or stop that app'
    );
    this.code = 'ENAMETAKEN';
    this.localName = name;
    this.holder = holder ?? null;
  }
}

/**
 * The per-user folder. `LOCAL_NAMES_DIR` overrides it (tests, packaging).
 * Linux: $XDG_RUNTIME_DIR/local-names (cleared at logout, so crash leftovers
 * do not outlive the session); without XDG_RUNTIME_DIR (cron, a bare
 * launcher), /run/user/<uid>/local-names when /run/user/<uid> exists and
 * belongs to the user (G2); else $XDG_STATE_HOME or ~/.local/state.
 * macOS: ~/Library/Application Support/local-names. Windows: %LOCALAPPDATA%.
 * `sys` ({ uid, stat }) is for tests.
 */
export function registryDir(env = process.env, platform = process.platform, sys = {}) {
  if (env.LOCAL_NAMES_DIR) return path.resolve(env.LOCAL_NAMES_DIR);
  const home = env.HOME || os.homedir();
  if (platform === 'darwin')
    return path.join(home, 'Library', 'Application Support', 'local-names');
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'local-names');
  }
  if (env.XDG_RUNTIME_DIR) return path.join(env.XDG_RUNTIME_DIR, 'local-names');
  const uid = sys.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null);
  if (uid !== null) {
    const run = path.join('/run/user', String(uid));
    try {
      const st = (sys.stat ?? fs.statSync)(run);
      if (st.isDirectory() && st.uid === uid) return path.join(run, 'local-names');
    } catch {
      /* no /run/user/<uid>: fall back to the state folder */
    }
  }
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'local-names');
}

/**
 * Create the folder owner-only, or check an existing one. Refuses a folder
 * owned by another user or open to group/others: we tighten our own folder,
 * we never trust someone else's.
 */
export function ensureDir(dir = registryDir()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return dir;
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${dir} belongs to another user; refusing to use it`);
  }
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  return dir;
}

/** Validate a name; returns it lowercased or throws. */
export function checkName(name) {
  const n = String(name ?? '')
    .trim()
    .toLowerCase();
  if (!NAME_RE.test(n)) {
    throw new Error(
      `"${name}" is not a valid local name: use lowercase letters, digits and dashes (one DNS label)`
    );
  }
  if (RESERVED_NAMES.has(n)) throw new Error(`"${n}" is reserved`);
  return n;
}

const entryPath = (dir, name) => path.join(dir, `${name}.json`);

/** True when a process with this pid exists (ours or not). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** True when this process is alive and ours: another user's holds no name of ours. */
export function pidIsOurs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Parse and shape-check one entry; null when it is not an entry. */
export function parseEntry(text) {
  let e;
  try {
    e = JSON.parse(text);
  } catch {
    return null;
  }
  if (!e || typeof e !== 'object' || e.schema !== SCHEMA) return null;
  if (typeof e.name !== 'string' || !NAME_RE.test(e.name)) return null;
  if (!Number.isInteger(e.pid)) return null;
  if (!isLoopbackUrl(e.url)) return null;
  return e;
}

/** Only loopback http addresses with an explicit port may be listed: the
 * front door never forwards off the machine. */
const LOOPBACK_URL_RE = /^http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost):(\d{1,5})\/?$/;
export function isLoopbackUrl(u) {
  const m = typeof u === 'string' ? LOOPBACK_URL_RE.exec(u) : null;
  return Boolean(m) && Number(m[1]) > 0 && Number(m[1]) < 65536;
}

/** Read one entry by name, without any liveness check. */
export function readEntry(name, { dir = registryDir() } = {}) {
  try {
    return parseEntry(fs.readFileSync(entryPath(dir, name), 'utf8'));
  } catch {
    return null;
  }
}

/** GET the entry's health path; resolves true on a 2xx within `timeoutMs`. */
export function checkHealth(entry, { timeoutMs = 1000 } = {}) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(entry.health || '/', entry.url);
    } catch {
      resolve(false);
      return;
    }
    const req = http.get(
      target,
      { timeout: timeoutMs, headers: { host: `${entry.name}.localhost` } },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 300);
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

/** The entry when its process is alive, else null. */
export function liveEntry(name, { dir = registryDir() } = {}) {
  const e = readEntry(name, { dir });
  return e && pidAlive(e.pid) ? e : null;
}

/**
 * True when an entry no longer holds its name (G3): its process is gone, or
 * the process is alive but the entry is more than `minAgeMs` old and its
 * health check fails twice, `gapMs` apart (a crashed app's pid now used by
 * another program). A young entry is never stale while its process lives: it
 * may still be starting. `health` is for tests.
 */
export async function isStale(
  entry,
  { now = Date.now(), minAgeMs = STALE_AGE_MS, gapMs = STALE_GAP_MS, health = checkHealth } = {}
) {
  if (!entry || !pidAlive(entry.pid)) return true;
  const started = Date.parse(entry.started_at);
  if (Number.isFinite(started) && now - started <= minAgeMs) return false;
  if (await health(entry)) return false;
  await new Promise((r) => setTimeout(r, gapMs));
  return !(await health(entry));
}

/** Every entry whose process is alive; with `health: true`, also healthy. */
export async function listLive({ dir = registryDir(), health = false } = {}) {
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files.sort()) {
    if (!f.endsWith('.json') || f === FRONT_DOOR_FILE) continue;
    const e = readEntry(f.slice(0, -5), { dir });
    if (!e || e.name !== f.slice(0, -5) || !pidAlive(e.pid)) continue;
    if (health && !(await checkHealth(e))) continue;
    out.push(e);
  }
  return out;
}

/** Remove entries whose process is gone. Returns the names removed. */
export function prune({ dir = registryDir() } = {}) {
  const removed = [];
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const f of files) {
    if (!f.endsWith('.json') || f === FRONT_DOOR_FILE) continue;
    const name = f.slice(0, -5);
    const e = readEntry(name, { dir });
    if (!e || !pidAlive(e.pid)) {
      fs.rmSync(entryPath(dir, name), { force: true });
      removed.push(name);
    }
  }
  return removed;
}

function writeExclusive(file, body) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeSync(fd, body);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Claim `name` and write the entry. Refuses (NameTakenError) a name a live
 * app holds; removes a stale entry (see isStale) and takes the name over.
 * Exclusive create, so two apps starting at once cannot both win.
 *
 * entry: { id?, version?, url, pid?, health?, connect?, tailnet? }
 * stale: options for isStale (tests).
 */
export async function register(name, entry, { dir = registryDir(), stale } = {}) {
  const n = checkName(name);
  ensureDir(dir);
  const record = {
    schema: SCHEMA,
    id: entry.id || crypto.randomUUID(),
    name: n,
    version: entry.version ?? null,
    url: entry.url,
    pid: entry.pid ?? process.pid,
    health: entry.health ?? '/healthz',
    connect: entry.connect ?? null,
    ...(entry.tailnet ? { tailnet: entry.tailnet } : {}),
    started_at: new Date().toISOString()
  };
  if (entry.tailnet && !TAILNET_MODES.includes(entry.tailnet)) {
    throw new Error(`tailnet must be one of ${TAILNET_MODES.join(', ')}, got ${entry.tailnet}`);
  }
  if (!isLoopbackUrl(record.url)) {
    throw new Error(`url must be a loopback http address, got ${record.url}`);
  }
  const file = entryPath(dir, n);
  const body = `${JSON.stringify(record, null, 2)}\n`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeExclusive(file, body);
      return record;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const holder = readEntry(n, { dir });
    if (holder && pidAlive(holder.pid)) {
      // Re-registering the same running process (a restart of its server) is fine.
      if (holder.pid === record.pid && holder.id === record.id) {
        fs.writeFileSync(file, body, { mode: 0o600 });
        return record;
      }
      if (!(await isStale(holder, stale))) throw new NameTakenError(n, holder);
    }
    // Remove the stale entry, unless another claimer replaced it meanwhile.
    if (readEntry(n, { dir })?.id === holder?.id) fs.rmSync(file, { force: true });
  }
  throw new NameTakenError(n, readEntry(n, { dir }));
}

/**
 * Pick a free name for an install: `base`, then `base-2`, `base-3`, ...
 * Two installs of the same product get two names. An install should keep the
 * name it got (in its own settings) and ask for it again at the next start.
 */
export async function pickName(base, { dir = registryDir(), max = 99, stale } = {}) {
  const b = checkName(base);
  for (let i = 1; i <= max; i++) {
    const n = i === 1 ? b : `${b}-${i}`;
    if (n.length > 63) break;
    const e = readEntry(n, { dir });
    if (!e || (await isStale(e, stale))) return n;
  }
  throw new Error(`no free local name left for "${b}"`);
}

/** Remove our entry, but only while it is still ours (same id). */
export function unregister(name, id, { dir = registryDir() } = {}) {
  const n = checkName(name);
  const e = readEntry(n, { dir });
  if (e && (id === undefined || e.id === id)) fs.rmSync(entryPath(dir, n), { force: true });
}

/**
 * `<name>` from a Host header when it is exactly `<name>.localhost[:port]`;
 * null for anything else (other domains, nested labels, bare localhost).
 */
export function nameFromHost(host) {
  if (typeof host !== 'string') return null;
  const h = host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  if (!h.endsWith('.localhost')) return null;
  const label = h.slice(0, -'.localhost'.length);
  return NAME_RE.test(label) && !RESERVED_NAMES.has(label) ? label : null;
}

/**
 * The Host check every app runs on every request (and WebSocket upgrade):
 * accept exactly its own name and its own loopback address. A page that
 * rebinds a DNS name to 127.0.0.1 still sends its own Host and is refused.
 */
export function hostAllowed(host, { name, port }) {
  if (typeof host !== 'string' || !host) return false;
  const h = host.trim().toLowerCase();
  if (name && nameFromHost(h) === name) return true;
  const own = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  return own.includes(h);
}

/** The front door's own state (port, pid), when it is running. */
export function frontDoorState({ dir = registryDir() } = {}) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, FRONT_DOOR_FILE), 'utf8'));
    return s && Number.isInteger(s.port) && pidAlive(s.pid) ? s : null;
  } catch {
    return null;
  }
}

/**
 * The address to show a person: `http://<name>.localhost` when the front door
 * holds port 80, `http://<name>.localhost:<port>` on its shared port, and the
 * app's direct address when the front door is not running.
 */
export function addressFor(entry, { dir = registryDir() } = {}) {
  const fd = frontDoorState({ dir });
  if (!fd) return { url: entry.url, named: false, direct: entry.url };
  const named =
    fd.port === 80 ? `http://${entry.name}.localhost` : `http://${entry.name}.localhost:${fd.port}`;
  return { url: named, named: true, direct: entry.url };
}
