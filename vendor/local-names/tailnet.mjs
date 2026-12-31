// Tailnet names (PANT-4789, docs/local-names.md section 9, ADR 0005): while an
// app that opted in runs and its switch is on, it has its own device on the
// person's tailnet, and so its own private https name. The front door runs
// this. Off by default, and then it starts nothing.
//
// Each device is one tools/local-names/tailnet-node process. It passes requests
// to our private Unix socket with the name of who is asking; `admit` decides.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { checkTailnetName } from './tailnet-check.mjs';
import { TAILNET_MODES, ensureDir, listLive, liveEntry, pidIsOurs } from './registry.mjs';
import { isOn, proofKey, readSettings } from './tailnet-settings.mjs';

export const TICK_MS = 2000;
/** The front door repeats the loud check this often while a name is up. */
export const RECHECK_MS = 10 * 60_000;
/** After a device fails, wait this long before the next try. */
const RETRY_MS = 30_000;
/** A check that takes longer than this counts as one that could not be made. */
const CHECK_LIMIT_MS = 15_000;
/** What a page of another site can send without being told apart by the browser's own rules. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Why this listed app cannot have a tailnet name, or null. `localhost` may be
 * two addresses, and then another user's program could sit at the second one;
 * a process of another user is not our app.
 */
function cannot(entry) {
  if (!TAILNET_MODES.includes(entry.tailnet)) return 'not_supported';
  if (new URL(entry.url).hostname === 'localhost') return 'needs_address';
  return pidIsOurs(entry.pid) ? null : 'not_ours';
}

/** The helper, where scripts/build-tailnet-node puts it. null when it is not installed. */
export function helperPath(stateDir, env = process.env) {
  const file = env.LOCAL_NAMES_TAILNET_HELPER || path.join(stateDir, 'bin', 'tailnet-node');
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

/** Only Tailscale's own sign-in page is ever shown as a link. */
export function safeAuthUrl(value) {
  try {
    const u = new URL(value);
    if (u.protocol === 'https:' && u.host === 'login.tailscale.com' && !u.username && !u.password)
      return u.href;
  } catch {
    /* not a link */
  }
  return null;
}

const HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

/** Start one helper process. `onState` gets each line; `onExit` once. */
export function spawnNode(helper, config, { onState, onExit }) {
  const child = spawn(helper, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  let over = false;
  const exited = new Promise((resolve) => {
    const end = () => {
      if (over) return;
      over = true;
      resolve();
      onExit();
    };
    child.once('error', end);
    child.once('exit', end);
  });
  child.stdin.on('error', () => {});
  child.stdin.write(`${JSON.stringify(config)}\n`);
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      onState(JSON.parse(line));
    } catch {
      /* not one of our lines */
    }
  });
  return {
    async stop() {
      child.stdin.end(); // the helper ends itself, and also when we crash
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
      await exited;
      clearTimeout(timer);
    }
  };
}

/**
 * Watches the list and the settings. `start(options)` is for tests in place of
 * spawnNode; `check` in place of the loud check. `onChange` is called after the
 * settings were read, so the front door can end what is no longer allowed.
 */
export function createTailnet({
  dir,
  stateDir,
  socket,
  helper = () => helperPath(stateDir),
  start = spawnNode,
  check = checkTailnetName,
  platform = process.platform,
  extra = {},
  onChange = () => {},
  checkLimitMs = CHECK_LIMIT_MS,
  now = Date.now,
  tickMs = TICK_MS
}) {
  const nodes = new Map(); // name -> { entry id, view, proc, retryAt, checkAt, stopping }
  const scheme = extra.insecure ? 'http' : 'https'; // insecure: a test tailnet without certificates
  let settings = readSettings(stateDir);
  let trouble = null;
  let keyed = false;
  let ticking = null;
  let closed = false;

  const letIn = (node, login) =>
    typeof login === 'string' &&
    login !== '' &&
    [node.view.owner, ...settings.allow].filter(Boolean).includes(login.toLowerCase());

  /** Read the choices again. Every reader comes here, so no change is ever missed. */
  function load() {
    settings = readSettings(stateDir);
    // Off means gone, at first sight: an off and on between two passes starts a new device, and a
    // check that was running then no longer counts.
    for (const n of nodes.values()) if (!isOn(settings, n.name)) drop(n).catch(() => {});
    onChange();
  }

  /** May this visit, let in before, go on? */
  const staysIn = ({ node, login }) =>
    nodes.get(node.name) === node &&
    !node.stopping &&
    node.view.state !== 'unsafe' &&
    isOn(settings, node.name) &&
    letIn(node, login);

  /**
   * Did a page of this very address send it? A browser always says so for these requests. A page
   * that sends no referrer has the Origin `null` in its own forms.
   */
  const ownPage = (headers, host) =>
    headers.origin === undefined || headers.origin === 'null'
      ? headers['sec-fetch-site'] === 'same-origin'
      : headers.origin === `${scheme}://${host}`;

  /** Decide one request from a device. Returns { entry, node, login } or { status, text }. */
  function admit({ headers, method }, upgrade = false) {
    load(); // a switch or a person taken off counts from this request on
    const node = nodes.get(headers['x-local-names-node']);
    if (!node?.view.host || node.stopping || !isOn(settings, node.name))
      return { status: 404, text: 'No such app.' };
    if (Object.keys(headers).some((h) => h.replaceAll('_', '-').startsWith('tailscale-funnel')))
      return { status: 403, text: 'This app is never open to the internet.' };
    if (String(headers.host).toLowerCase().replace(/:443$/, '') !== node.view.host)
      return { status: 421, text: 'This address only answers its own name.' };
    if (!letIn(node, headers['tailscale-user-login']))
      return { status: 403, text: 'This app is private. Its owner can let you in.' };
    // Closed to everybody until the check has passed.
    if (node.view.state !== 'ready')
      return { status: 503, text: 'This address is being checked. Try again in a moment.' };
    // Any page in this person's browser can send these, and we would vouch for it.
    if ((upgrade || !SAFE_METHODS.has(method)) && !ownPage(headers, node.view.host))
      return { status: 403, text: 'Only a page of this address itself can do that.' };
    // The app this device was started for, not whatever holds its name now.
    const entry = liveEntry(node.name, { dir });
    if (entry?.id !== node.entryId || cannot(entry)) return { status: 404, text: 'No such app.' };
    return { entry, node, login: headers['tailscale-user-login'] };
  }

  function drop(node) {
    node.stopping = true;
    return (node.gone ??= Promise.resolve(node.proc?.stop()).finally(() => {
      if (nodes.get(node.name) === node) nodes.delete(node.name);
    }));
  }

  function up(entry, file) {
    const node = { name: entry.name, entryId: entry.id, view: { state: 'starting' }, checkAt: 0 };
    nodes.set(entry.name, node);
    try {
      startDevice(node, file);
    } catch (e) {
      // This app's trouble, not the others'.
      node.view = { state: 'error', message: e.message };
      node.retryAt = now() + RETRY_MS;
    }
  }

  function startDevice(node, file) {
    const nodeDir = path.join(stateDir, 'nodes', node.name);
    ensureDir(stateDir);
    ensureDir(path.join(stateDir, 'nodes'));
    ensureDir(nodeDir);
    let authKey;
    if (settings.auth_key_file) {
      try {
        authKey = fs.readFileSync(settings.auth_key_file, 'utf8').trim();
      } catch {
        node.keyError = 'the sign-in key file could not be read';
      }
    }
    node.proc = start(
      file,
      { name: node.name, dir: nodeDir, socket, auth_key: authKey, ...extra },
      {
        onState(s) {
          if (node.stopping || node.view.state === 'unsafe') return;
          node.view =
            s.state === 'ready' && HOST_RE.test(s.host ?? '')
              ? // `checking` until the loud check passed once: only then is the name shown as open.
                { state: 'checking', host: s.host, owner: s.owner || null }
              : {
                  state: s.state === 'ready' ? 'error' : String(s.state),
                  ...(safeAuthUrl(s.auth_url) ? { auth_url: safeAuthUrl(s.auth_url) } : {}),
                  ...(s.message ? { message: String(s.message).slice(0, 300) } : {})
                };
          if (node.view.state === 'checking') {
            node.checkAt = 0;
            tick();
          }
        },
        onExit() {
          if (node.stopping) return;
          node.proc = null;
          if (node.view.state !== 'unsafe')
            node.view = {
              state: 'error',
              message: node.view.state === 'error' ? node.view.message : 'the device stopped'
            };
          node.retryAt = now() + RETRY_MS;
        }
      }
    );
  }

  /** Give up on a check that hangs: only its own app waits for it. */
  function inTime(checking) {
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('it took too long')), checkLimitMs);
    });
    return Promise.race([checking, limit]).finally(() => clearTimeout(timer));
  }

  async function recheck(node, entry) {
    const { view } = node;
    node.checkAt = now() + RECHECK_MS;
    let report;
    let why;
    try {
      const { host, owner } = view;
      report = await inTime(check({ entry, host, owner, socket }));
      const open = report.find((r) => r.required && r.result !== 'passed');
      why = open && (open.text || open.id);
    } catch (e) {
      report = null;
      why = `the check could not be made: ${e.message}`;
    }
    if (node.stopping || node.view !== view) return; // about a device that is gone or changed
    node.report = report;
    const failed = report?.find((r) => r.result === 'failed');
    if (failed) {
      // Taken down, and it stays down until the app restarts or its switch is flipped.
      node.view = { state: 'unsafe', message: failed.text };
      const { proc } = node;
      node.proc = null;
      onChange();
      await proc?.stop();
    } else if (why) {
      node.view = { ...view, state: 'checking', message: why };
      node.checkAt = now() + 5000;
    } else node.view = { state: 'ready', host: view.host, owner: view.owner };
  }

  /** One pass. It never waits for an app or a device, so one that hangs holds up no other. */
  async function step() {
    load();
    const anyOn = settings.all || Object.values(settings.apps).some(Boolean);
    if (!anyOn && nodes.size === 0) return;
    const apps = await listLive({ dir });
    const file = platform === 'win32' ? null : helper();
    const wanted = new Map(
      apps.filter((e) => file && isOn(settings, e.name) && !cannot(e)).map((e) => [e.name, e])
    );
    for (const n of nodes.values())
      if (wanted.get(n.name)?.id !== n.entryId) drop(n).catch(() => {});
    onChange();
    if (closed) return;
    // A new key with each front door: one that leaked is worth nothing after a restart.
    if (wanted.size) keyed = Boolean(proofKey(dir, { create: true, fresh: !keyed }));
    for (const [name, entry] of wanted) {
      const node = nodes.get(name);
      if (!node) up(entry, file);
      else if (node.view.state === 'error' && !node.proc && now() >= node.retryAt) up(entry, file);
    }
    for (const n of nodes.values())
      if (n.view.host && !n.stopping && !n.checking && now() >= n.checkAt)
        n.checking = recheck(n, wanted.get(n.name))
          .catch(() => {})
          .finally(() => {
            n.checking = null;
          });
  }

  function tick() {
    if (closed) return Promise.resolve();
    // One at a time. A change during a pass is picked up by the next one.
    return (ticking ??= step()
      .then(
        () => (trouble = null),
        (e) => (trouble = e.message)
      )
      .finally(() => {
        ticking = null;
      }));
  }

  /** What to show a person. Never a key. */
  async function status() {
    load();
    const apps = await listLive({ dir });
    const why = (e) => {
      const no = cannot(e);
      if (no === 'not_supported') return { state: no };
      if (!isOn(settings, e.name)) return { state: 'off' };
      if (no) return { state: no };
      if (platform === 'win32') return { state: 'not_on_windows' };
      const n = nodes.get(e.name);
      if (!n) return { state: helper() ? 'starting' : 'no_helper' };
      return {
        ...n.view,
        entry: { name: e.name, url: e.url, health: e.health },
        ...(n.keyError ? { key_error: n.keyError } : {}),
        check: n.report ?? null
      };
    };
    return {
      apps: apps.map((e) => ({ name: e.name, on: isOn(settings, e.name), ...why(e) })),
      settings: { all: settings.all, allow: settings.allow },
      folder: stateDir,
      ...(settings.error || trouble ? { error: settings.error || trouble } : {})
    };
  }

  const timer = setInterval(tick, tickMs);
  timer.unref();
  tick();
  return {
    admit,
    staysIn,
    tick,
    status,
    async close() {
      closed = true;
      clearInterval(timer);
      await ticking;
      await Promise.all([...nodes.values()].map(drop));
    }
  };
}
