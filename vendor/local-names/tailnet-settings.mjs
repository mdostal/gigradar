// What the person chose about tailnet names (PANT-4789, docs/local-names.md
// section 9), and the key that proves a request came through the front door.
//
// The settings and each app's device identity must outlive a logout, and the
// Linux list folder does not, so they live in a folder of their own (0700).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkName, ensureDir, registryDir } from './registry.mjs';

/** The header that carries the front door's proof to an app. */
export const PROOF_HEADER = 'x-local-names-proof';
const PROOF_FILE = '.tailnet-proof';
const SETTINGS_FILE = 'settings.json';

/** The folder for settings and device identities that goes with this list folder. */
export function tailnetDir(dir = registryDir(), env = process.env, platform = process.platform) {
  // A list folder of its own (tests, packaging) never shares the person's devices.
  const usual = { ...env };
  delete usual.LOCAL_NAMES_DIR;
  if (path.resolve(dir) !== registryDir(usual, platform)) return `${path.resolve(dir)}-tailnet`;
  const home = env.HOME || os.homedir();
  if (platform === 'darwin')
    return path.join(home, 'Library', 'Application Support', 'local-names-tailnet');
  if (platform === 'win32')
    return path.join(
      env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
      'local-names-tailnet'
    );
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'local-names-tailnet');
}

const OFF = () => ({ schema: 1, all: false, apps: {}, allow: [], auth_key_file: null });

/** The person's choice. No file is off. A file we cannot read or understand is off, with `error`. */
export function readSettings(stateDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(stateDir, SETTINGS_FILE), 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? OFF() : { ...OFF(), error: `settings not readable (${e.code})` };
  }
  try {
    const s = JSON.parse(text);
    if (s.schema !== 1 || typeof s.all !== 'boolean') throw new Error('shape');
    return {
      schema: 1,
      all: s.all,
      apps: Object.fromEntries(
        Object.entries(s.apps ?? {}).filter(([, on]) => typeof on === 'boolean')
      ),
      allow: (s.allow ?? []).filter((l) => typeof l === 'string'),
      auth_key_file: typeof s.auth_key_file === 'string' ? s.auth_key_file : null
    };
  } catch {
    return {
      ...OFF(),
      error: `${path.join(stateDir, SETTINGS_FILE)} is not valid; tailnet names are off`
    };
  }
}

/** One change at a time: a second writer waits, so neither loses what the other wrote. */
function lockSettings(stateDir) {
  const file = path.join(stateDir, 'settings.lock');
  const until = Date.now() + 2000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(file, 'wx', 0o600));
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    // A change takes milliseconds, so an old lock is a crashed writer's.
    const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (age > 10_000) fs.rmSync(file, { force: true });
    else if (Date.now() > until) throw new Error('the settings are being changed; try again');
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}

/** Change the settings: `change(settings)` edits a copy, written in one step. */
export function changeSettings(stateDir, change) {
  ensureDir(stateDir);
  const unlock = lockSettings(stateDir);
  try {
    return writeSettings(stateDir, change);
  } finally {
    unlock();
  }
}

function writeSettings(stateDir, change) {
  const s = readSettings(stateDir);
  delete s.error;
  change(s);
  const file = path.join(stateDir, SETTINGS_FILE);
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
  return s;
}

export const isOn = (settings, name) =>
  Object.hasOwn(settings.apps, name) ? settings.apps[name] : settings.all;

/** The switch for one app, or for all (`name` null; that clears the per-app choices). */
export function setSwitch(stateDir, name, on) {
  const app = name === null ? null : checkName(name);
  return changeSettings(stateDir, (s) => {
    if (app === null) Object.assign(s, { all: on, apps: {} });
    else s.apps[app] = on;
  });
}

/** Let one more login in, or no longer. The device's own person is always let in. */
export function setAllowed(stateDir, login, allowed) {
  const l = String(login ?? '')
    .trim()
    .toLowerCase();
  // One exact login. A pattern would let in people nobody named.
  if (!/^[^\s*,@]+@[^\s*,@]+$/.test(l))
    throw new Error(`"${login}" is not one tailnet login (name@example.com)`);
  return changeSettings(stateDir, (s) => {
    s.allow = s.allow.filter((x) => x !== l);
    if (allowed) s.allow.push(l);
  });
}

/**
 * The key the front door signs with, so apps can tell it from any other program
 * that reaches their port. One per user, readable by that user only, never sent.
 * `create` makes one when there is none; `fresh` always makes a new one.
 */
export function proofKey(dir = registryDir(), { create = false, fresh = false } = {}) {
  const file = path.join(dir, PROOF_FILE);
  const read = () => {
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) return null;
      if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) return null;
      const key = fs.readFileSync(file, 'utf8').trim();
      return /^[a-f0-9]{64}$/.test(key) ? key : null;
    } catch {
      return null;
    }
  };
  const have = fresh ? null : read();
  if (have || !(create || fresh)) return have;
  ensureDir(dir);
  // A new file every time: an unusable one (wrong owner, open to others) is replaced, never trusted.
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, `${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
  return read();
}

/** True for a header only the front door may set. Some servers read `_` as `-`. */
export function isIdentityHeader(header) {
  return /^(?:tailscale|x-local-names)-/.test(header.toLowerCase().replaceAll('_', '-'));
}

/** A proof is good for this many seconds, both ways. */
const PROOF_SECONDS = 60;

/**
 * The proof for one request: who is asking, for which running app, and when.
 * Whoever receives one can neither use it at another app nor name somebody else.
 */
export function signProof(key, { id, login, name = '' }, at = Math.floor(Date.now() / 1000)) {
  const said = Buffer.from([at, id, login, name].join('\n'), 'latin1'); // the bytes of the headers
  return `v1.${at}.${crypto.createHmac('sha256', key).update(said).digest('hex')}`;
}

export function proofOk(key, proof, who, now = Date.now()) {
  const at = /^v1\.(\d{1,12})\.[a-f0-9]{64}$/.exec(proof ?? '')?.[1];
  if (!key || !who.id || !who.login || !at) return false;
  if (Math.abs(now / 1000 - Number(at)) > PROOF_SECONDS) return false;
  return crypto.timingSafeEqual(Buffer.from(proof), Buffer.from(signProof(key, who, at)));
}
