// The local front door (vulcan#134, PANT-4425): one small reverse proxy per
// user that opens each running app by name. A request for
// `http://<name>.localhost[:port]/...` is looked up in the list of running
// apps (lib/local-names/registry.mjs) and passed on to that app's loopback
// address, with the original Host, as a stream (so streamed answers flow as
// they are written) and with WebSocket upgrades piped both ways.
//
// What it refuses:
//   - a Host that is not exactly `<name>.localhost` (421): no other site can
//     use it, even one that rebinds its DNS name to 127.0.0.1;
//   - a name no live app holds (404), or an app that is not healthy (502):
//     it routes only to entries whose health check answers 2xx;
//   - a connection from another user of the computer (403), checked once per
//     connection (Linux: /proc/net/tcp; macOS: lsof, which only sees our own
//     user's sockets);
//   - anything from another device: it listens on loopback only.
//
// It is optional. An app works fully without it, at its direct address.
import { acquire } from './control.mjs';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  FRONT_DOOR_FILE,
  checkHealth,
  ensureDir,
  liveEntry,
  nameFromHost,
  registryDir
} from './registry.mjs';
import { createTailnet } from './tailnet.mjs';
import { isPageHost, servePage } from './tailnet-page.mjs';
import {
  PROOF_HEADER,
  isIdentityHeader,
  proofKey,
  signProof,
  tailnetDir
} from './tailnet-settings.mjs';

/** Linux receives port 80 only via the opt-in launcher. */
export const DEFAULT_SHARED_PORT = 47080;
export function defaultPorts(env = process.env) {
  const shared = Number(env.LOCAL_NAMES_PORT) || DEFAULT_SHARED_PORT;
  const ports = Array.from({ length: 10 }, (_, i) => shared + i);
  return process.platform === 'linux' ? ports.filter((p) => p !== 80) : [80, ...ports];
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade'
]);

function hexPort(addr) {
  return parseInt(addr.split(':').pop(), 16);
}

/**
 * Linux: the uid that owns the client end of this loopback connection, read
 * from /proc/net/tcp{,6}. null when the line is not found.
 */
export function linuxPeerUid({ clientPort, serverPort }, read = (f) => fs.readFileSync(f, 'utf8')) {
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text;
    try {
      text = read(f);
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 8) continue;
      if (hexPort(cols[1]) === clientPort && hexPort(cols[2]) === serverPort)
        return Number(cols[7]);
    }
  }
  return null;
}

/**
 * macOS: lsof run as us lists only our own user's sockets, so the client end
 * (`client->server`) shows up exactly when the client is one of our processes.
 */
export function darwinPeerIsUs({ clientPort, serverPort }, exec = execFile) {
  return new Promise((resolve) => {
    exec(
      'lsof',
      ['-nP', `-iTCP:${clientPort}`, '-sTCP:ESTABLISHED', '-Fn'],
      { timeout: 2000 },
      (err, stdout) => {
        const want = new RegExp(
          `:${clientPort}->(?:127\\.0\\.0\\.1|\\[::1\\]|localhost):${serverPort}$`
        );
        resolve(
          String(stdout || '')
            .split('\n')
            .some((l) => l.startsWith('n') && want.test(l))
        );
      }
    );
  });
}

/** The default check: same user as the front door. Resolves true/false. */
export async function sameUserPeer(socket) {
  const ids = { clientPort: socket.remotePort, serverPort: socket.localPort };
  if (process.platform === 'linux') return linuxPeerUid(ids) === process.getuid();
  if (process.platform === 'darwin') return darwinPeerIsUs(ids);
  // Windows and others: no per-user check yet (docs/local-names.md says so).
  return true;
}

/**
 * True when only we (or root) listen at this port, so what we tell the app
 * about a person reaches no other user's program (section 9).
 */
export async function ourListener(port, read = (f) => fs.readFileSync(f, 'utf8')) {
  if (process.platform === 'darwin')
    // Run as us, lsof lists our own sockets only.
    return new Promise((resolve) => {
      const args = ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'];
      execFile('lsof', args, { timeout: 2000 }, (e, out) => resolve(/^n/m.test(String(out || ''))));
    });
  const uids = [];
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try {
      text = read(f);
    } catch {
      /* no IPv6 here */
    }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols[3] === '0A' && hexPort(cols[1]) === port) uids.push(Number(cols[7]));
    }
  }
  return uids.length > 0 && uids.every((uid) => uid === process.getuid() || uid === 0);
}

function plain(res, status, text) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(`${text}\n`);
}

/** What we say about a request; it replaces whatever the visitor sent. */
function forwardedHeaders(req, proof) {
  // From a tailnet device: it already set who and where from; we add our proof.
  if (proof !== undefined) return { [PROOF_HEADER]: proof };
  return {
    'x-forwarded-for': req.socket.remoteAddress,
    'x-forwarded-host': req.headers.host,
    'x-forwarded-proto': 'http'
  };
}

/**
 * Build the front door's request handling. Returns an http.Server that is not
 * listening yet; `listen` it on loopback. `peerCheck(socket)` resolves true
 * for a connection we serve (default: same user). With `tailnet` it serves the
 * tailnet devices instead (section 9): `tailnet.admit` names the app or refuses.
 * `page(req, res)` answers front-door.localhost.
 */
export function createFrontDoor({
  dir = registryDir(),
  peerCheck = sameUserPeer,
  health = checkHealth,
  healthyForMs = 2000,
  tailnet,
  page
} = {}) {
  const server = http.createServer();
  // Routes only to healthy entries. A passed check is trusted for
  // `healthyForMs` (per entry id), so a busy page does not check every request.
  const healthy = new Map();
  const isHealthy = async (entry) => {
    const h = healthy.get(entry.name);
    if (h && h.id === entry.id && h.until > Date.now()) return true;
    const ok =
      (!tailnet || (await ourListener(Number(new URL(entry.url).port) || 80))) &&
      (await health(entry));
    if (ok) healthy.set(entry.name, { id: entry.id, until: Date.now() + healthyForMs });
    else healthy.delete(entry.name);
    return ok;
  };
  // What is going on for people at tailnet names, so it can end when they are taken off.
  const visits = new Set();
  server.endVisits = () => {
    for (const v of visits) if (!tailnet.staysIn(v)) v.end();
  };
  const peerOk = new WeakMap();
  const allowed = (socket) => {
    if (!peerOk.has(socket))
      peerOk.set(
        socket,
        Promise.resolve(peerCheck(socket)).catch(() => false)
      );
    return peerOk.get(socket);
  };
  // Every socket, upgraded ones included, so close() can end them all.
  server.openSockets = new Set();
  server.on('connection', (socket) => {
    server.openSockets.add(socket);
    socket.on('close', () => server.openSockets.delete(socket));
    allowed(socket);
  });

  // Only a tailnet device may say who is asking.
  const passes = (header) =>
    !isIdentityHeader(header) || (tailnet && /^tailscale-user-(?:login|name)$/i.test(header));

  /** A request from a tailnet device. `answer` closes when the visit is over. */
  const tailnetTarget = async (req, answer, upgrade) => {
    const admitted = tailnet.admit(req, upgrade);
    if (admitted.status) return admitted;
    const { entry, node, login } = admitted;
    let over = false;
    const visit = {
      node,
      login,
      end() {
        over = true;
        req.socket.destroy();
      }
    };
    visits.add(visit);
    answer.on('close', () => visits.delete(visit));
    const url = new URL(entry.url);
    if (!(await isHealthy(entry)))
      return { status: 502, text: `"${entry.name}" is not answering its health check.` };
    const key = proofKey(dir);
    if (over || !key) return { status: 503, text: 'This address is not ready.' };
    const name = req.headers['tailscale-user-name'];
    return { entry, url, proof: signProof(key, { id: entry.id, login, name }) };
  };

  const target = async (req, answer, upgrade = false) => {
    if (tailnet) return tailnetTarget(req, answer, upgrade);
    const name = nameFromHost(req.headers.host);
    if (!name) return { status: 421, text: 'This address only answers <app>.localhost names.' };
    const entry = liveEntry(name, { dir });
    if (!entry) return { status: 404, text: `No running app is called "${name}".` };
    if (!(await isHealthy(entry)))
      return { status: 502, text: `"${name}" is not answering its health check.` };
    return { entry, url: new URL(entry.url) };
  };

  server.on('request', async (req, res) => {
    if (!(await allowed(req.socket))) return plain(res, 403, 'Not your front door.');
    if (page && isPageHost(req.headers.host)) return page(req, res);
    const t = await target(req, res);
    if (!t.entry) return plain(res, t.status, t.text);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers))
      if (!HOP_BY_HOP.has(k) && passes(k)) headers[k] = v;
    Object.assign(headers, forwardedHeaders(req, t.proof));
    const up = http.request(
      {
        hostname: t.url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(t.url.port) || 80,
        method: req.method,
        path: req.url,
        headers
      },
      (upRes) => {
        const out = {};
        for (const [k, v] of Object.entries(upRes.headers)) if (!HOP_BY_HOP.has(k)) out[k] = v;
        res.writeHead(upRes.statusCode, upRes.statusMessage, out);
        res.flushHeaders();
        upRes.pipe(res);
      }
    );
    up.on('error', () => {
      if (!res.headersSent) plain(res, 502, `"${t.entry.name}" did not answer.`);
      else res.destroy();
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });

  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => {});
    const refuse = (status, text) => {
      socket.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nconnection: close\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`
      );
    };
    if (!(await allowed(socket))) return refuse(403, 'Not your front door.');
    const t = await target(req, socket, true);
    if (!t.entry) return refuse(t.status, t.text);
    const up = net.connect(Number(t.url.port) || 80, t.url.hostname.replace(/^\[|\]$/g, ''));
    up.on('error', () => socket.destroy());
    socket.on('close', () => up.destroy());
    up.on('connect', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      const ours = forwardedHeaders(req, t.proof);
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const h = req.rawHeaders[i];
        if (passes(h) && !(h.toLowerCase() in ours)) lines.push(`${h}: ${req.rawHeaders[i + 1]}`);
      }
      for (const [k, v] of Object.entries(ours)) lines.push(`${k}: ${v}`);
      up.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'); // the bytes as they came
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
  });
  return server;
}

function listenOn(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      server.off('listening', onListening);
      reject(e);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(typeof port === 'object' ? port : { port, host, exclusive: true });
  });
}

/**
 * Start the front door: one per user. Acquires the private control socket,
 * binds loopback and atomically publishes the ready address. `tailnet` holds
 * options for createTailnet (tests), or is false for a front door without it.
 */
export async function startFrontDoor({
  dir = registryDir(),
  ipv4,
  ipv6,
  ports = defaultPorts(),
  peerCheck,
  tailnet: tailnetOptions = {}
} = {}) {
  ensureDir(dir);
  const stateFile = path.join(dir, FRONT_DOOR_FILE);
  let ready;
  const status = new Promise((resolve) => {
    ready = resolve;
  });
  let tailnet = null;
  let devices = null;
  const lock = await acquire(
    dir,
    status,
    () => close(),
    () => tailnet?.status()
  );
  if (lock.already) return lock;

  const stateDir = tailnetDir(dir);
  const page = (req, res) =>
    tailnet
      ? servePage(req, res, { tailnet, stateDir }).catch(() => res.destroy())
      : plain(res, 404, 'Tailnet names are not available here.');
  const v4 = createFrontDoor({ dir, peerCheck, page });
  const v6 = createFrontDoor({ dir, peerCheck, page });
  let closing;
  function close() {
    return (closing ??= (async () => {
      await tailnet?.close();
      await Promise.all(
        [v4, v6, devices]
          .filter((s) => s?.listening)
          .map(
            (s) =>
              new Promise((resolve) => {
                s.close(resolve);
                for (const socket of s.openSockets) socket.destroy();
              })
          )
      );
      try {
        fs.rmSync(stateFile, { force: true });
      } finally {
        lock.release();
      }
    })());
  }
  try {
    let port = null;
    let lastErr = null;
    for (const p of ipv4 >= 0 ? [{ fd: ipv4 }] : ports) {
      try {
        port = await listenOn(v4, p, '127.0.0.1');
        break;
      } catch (e) {
        lastErr = e;
        if (!['EADDRINUSE', 'EACCES', 'EPERM'].includes(e.code)) break;
      }
    }
    if (port === null) {
      throw new Error(`front door found no free loopback port (${lastErr?.code ?? 'unknown'})`);
    }
    const v6up = await listenOn(v6, ipv6 >= 0 ? { fd: ipv6 } : port, '::1').then(
      () => true,
      () => false
    );
    if (tailnetOptions && process.platform !== 'win32') {
      // Same folder, and as short, as the control socket, so only this user reaches
      // it. We hold the lock: a socket left here is a dead front door's.
      const socket = path.join(path.resolve(dir), '.tn');
      try {
        fs.rmSync(socket, { force: true });
        tailnet = createTailnet({
          dir,
          stateDir,
          socket,
          onChange: () => devices?.endVisits(),
          ...tailnetOptions
        });
        devices = createFrontDoor({ dir, peerCheck: () => true, tailnet });
        await listenOn(devices, { path: socket });
      } catch {
        // The front door works without tailnet names.
        await tailnet?.close();
        tailnet = null;
      }
    }
    const state = { pid: process.pid, port, ipv6: v6up, started_at: new Date().toISOString() };
    const tmp = stateFile + '.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, stateFile);
    ready(state);
    return { port, close };
  } catch (e) {
    ready(null);
    await close();
    throw e;
  }
}
