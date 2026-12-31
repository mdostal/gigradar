// The app side of the local-names standard (vulcan#134, PANT-4425), for Node
// products: listen on loopback at a port the system picks (or a fixed one from
// a setting), guard every request with the Host check, write the entry in the
// list of running apps, and remove it when the app stops.
//
//   const app = await startLocalApp(server, { name: 'sosia', version: '1.2.0' });
//   console.log(`Open ${app.address.url}`); // http://sosia.localhost:47080, or the direct address
//
// The front door is optional: without it the app still runs, at its direct
// address. A desktop window should talk to `app.directUrl`.
import { control } from './control.mjs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  addressFor,
  checkName,
  frontDoorState,
  hostAllowed,
  pickName,
  register,
  registryDir,
  unregister
} from './registry.mjs';

function trackSockets(server) {
  const open = new Set();
  server.on('connection', (socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
  });
  return open;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1' }, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

/**
 * Install the Host check in front of the server's own handlers. Requests and
 * WebSocket upgrades with any other Host get 421 and never reach the app.
 * Attach the app's `request` / `upgrade` handlers before calling this.
 */
export function guardHost(server, allowed) {
  const wrap = (event, refuse) => {
    const handlers = server.listeners(event);
    server.removeAllListeners(event);
    server.on(event, (req, ...rest) => {
      if (allowed(req.headers.host)) {
        if (!handlers.length && event === 'upgrade') rest[0].destroy();
        for (const h of handlers) h.call(server, req, ...rest);
        return;
      }
      refuse(req, ...rest);
    });
  };
  wrap('request', (req, res) => {
    res.writeHead(421, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Wrong host for this app.\n');
  });
  wrap('upgrade', (req, socket) => {
    socket.end(
      'HTTP/1.1 421 Misdirected Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n'
    );
  });
}

/**
 * Start `server` (an http.Server with its handlers attached) under a local name.
 * Options: name (the base; `name-2` etc. when taken, unless `exactName`),
 * version, health (path, default /healthz), connect (path, optional),
 * port (0 = system picks; a fixed port is a setting, never the default),
 * dir (the registry folder), frontDoor (start the shared front door when none
 * runs; default true, so it starts with the first app that needs it).
 * Returns { name, port, directUrl, address, entry, stop }.
 */
export async function startLocalApp(server, opts) {
  const dir = opts.dir ?? registryDir();
  const sockets = trackSockets(server);
  const port = await listen(server, opts.port ?? 0);
  const directUrl = `http://127.0.0.1:${port}`;
  const name = opts.exactName ? checkName(opts.name) : await pickName(opts.name, { dir });
  guardHost(server, (host) => hostAllowed(host, { name, port }));
  let entry;
  try {
    entry = await register(
      name,
      {
        url: directUrl,
        version: opts.version,
        health: opts.health,
        connect: opts.connect,
        id: opts.id
      },
      { dir }
    );
  } catch (e) {
    // A refused name is told to the person, and the app still runs at its direct address.
    server.emit('localNameRefused', e);
    return {
      name: null,
      port,
      directUrl,
      address: { url: directUrl, named: false, direct: directUrl },
      entry: null,
      error: e,
      stop: () => close(server, sockets)
    };
  }
  if (opts.frontDoor !== false) await ensureFrontDoor({ dir });
  const cleanup = () => unregister(name, entry.id, { dir });
  // Removed on a normal exit or stop(). After a crash or a kill the entry stays,
  // but its process is gone, so it is ignored and the next claim replaces it.
  process.once('exit', cleanup);
  return {
    name,
    port,
    directUrl,
    entry,
    get address() {
      return addressFor(entry, { dir });
    },
    stop: async () => {
      cleanup();
      process.off('exit', cleanup);
      await close(server, sockets);
    }
  };
}

function close(server, sockets) {
  return new Promise((r) => {
    server.close(() => r());
    // Upgraded (WebSocket) sockets are not closed by server.close(); end them too.
    for (const s of sockets) s.destroy();
  });
}

/**
 * Start the front door when none is running, as a detached process of its
 * own (it outlives this app and serves every app of this user). Resolves the
 * front door's state, or null when it did not come up within `timeoutMs`;
 * the app works without it either way.
 */
export async function ensureFrontDoor({ dir = registryDir(), timeoutMs = 3000 } = {}) {
  try {
    const running = await control('status', dir);
    if (running) return running;
  } catch {
    // An unavailable control socket (e.g. a path beyond the Unix limit)
    // must not prevent the app from returning its direct URL.
    return null;
  }
  const entry = fileURLToPath(new URL('./daemon.mjs', import.meta.url));
  const options = { detached: true, stdio: 'ignore' };
  const args = [entry, dir];
  const plain = () => {
    const child = spawn(process.execPath, args, options);
    child.on('error', () => {});
    child.unref();
  };
  if (process.platform === 'linux') {
    const launcher = spawn(
      '/usr/local/libexec/vulcan-front-door',
      [process.execPath, ...args],
      options
    );
    launcher.once('error', plain);
    launcher.unref();
  } else plain();
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50));
    const s = frontDoorState({ dir });
    if (s?.port) {
      const state = await control('status', dir).catch(() => null);
      if (state) return state;
    }
  }
  return null;
}
