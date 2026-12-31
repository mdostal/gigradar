#!/usr/bin/env node
// Starts the dashboard, in every way GigRadar runs: `npm run dev`, `npm run
// start`, systemd, Electron and the packaged app (PANT-4783).
//
// It follows the local-names contract (mdostal/vulcan docs/local-names.md;
// the code is in vendor/local-names): the system picks the port, only this
// computer can connect, the dashboard opens at http://gigradar.localhost, and
// a request with any other Host is refused before Next.js sees it. See
// docs/ARCHITECTURE.md, "The local address".
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { fromTailnet, guardHost } from "../vendor/local-names/app.mjs";
import { addressFor, hostAllowed, NameTakenError, pickName, register, registryDir, unregister } from "../vendor/local-names/registry.mjs";
import { APP_NAME, installDataDir, liveRuns, readState, writeState } from "./address.mjs";
import { browserOpensLocalNames, openOldAddress, portInUse } from "./old-address.mjs";
import { NOT_OWNER, ownerCheck, TAILNET_MODE } from "./tailnet.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The port every install used before it had a local name. Only the move-over reads it. */
const OLD_PORT = 3000;
/** How long an install's old address keeps redirecting. */
export const OLD_ADDRESS_DAYS = 30;
/** A Google sign-in is given up after 10 minutes (src/lib/auth/oauth2.ts); hold the old port a little longer. */
const SIGN_IN_HOLD_MS = 11 * 60_000;
/** Desktop shells wait for this line on stdout and open the address in it. */
export const READY_PREFIX = "GIGRADAR_READY ";

/**
 * @typedef {{ request: (req: http.IncomingMessage, res: http.ServerResponse) => unknown, upgrade: (req: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => unknown }} Handlers
 * @typedef {Record<string, string | undefined>} Env
 */

/** @param {unknown} value */
function toPort(value) {
  const text = String(value ?? "").trim();
  const port = Number(text);
  return /^\d+$/.test(text) && port > 0 && port < 65536 ? port : null;
}

/**
 * The port the owner fixed on purpose, or null: the system picks. In order:
 * `--port`, `GIGRADAR_PORT` (environment, then the data directory's .env),
 * `PORT`.
 * @param {string[]} args @param {Env} env @param {string} dataDir
 */
export function fixedPort(args, env, dataDir) {
  let fromFile;
  try {
    fromFile = parseEnv(fs.readFileSync(path.join(dataDir, ".env"), "utf8")).GIGRADAR_PORT;
  } catch {
    // No .env: nothing set there.
  }
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split("=", 2);
    if (flag !== "--port" && flag !== "-p") {
      throw new Error(`unknown option "${args[i]}". GigRadar takes --port <number>; it always listens on this computer only.`);
    }
    const value = inline ?? args[++i];
    if (value !== "0" && !toPort(value)) throw new Error(`"${value ?? ""}" is not a port.`);
    return toPort(value);
  }
  return toPort(env.GIGRADAR_PORT) ?? toPort(fromFile) ?? toPort(env.PORT);
}

/**
 * An install from before local names has data. One whose scan or MCP server ran
 * before its first dashboard looks the same; it only gets a redirect it does
 * not need.
 * @param {string} dataDir @param {Env} env
 */
function hasData(dataDir, env) {
  const db = env.GIGRADAR_DB_PATH?.trim();
  return ["config.json", "gigs.db", "profiles"].some((name) => fs.existsSync(path.join(dataDir, name))) || !!(db && fs.existsSync(db));
}

/** @param {http.Server} server @param {number} port @returns {Promise<number>} */
function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host: "127.0.0.1" }, () => {
      server.off("error", reject);
      resolve(/** @type {import("node:net").AddressInfo} */ (server.address()).port);
    });
  });
}

/** Start the shared front door with a clean environment; see front-door.mjs. @param {string} dir @param {Env} env @returns {Promise<void>} */
function startFrontDoor(dir, env) {
  const keep = ["HOME", "PATH", "USER", "LOGNAME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "LOCAL_NAMES_DIR", "LOCAL_NAMES_PORT", "LOCAL_NAMES_TAILNET_HELPER", "LOCALAPPDATA", "USERPROFILE", "SystemRoot", "TMPDIR", "TEMP", "TMP"];
  const clean = Object.fromEntries(keep.flatMap((key) => (env[key] ? [[key, env[key]]] : [])));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, "server", "front-door.mjs"), dir], {
      cwd: os.homedir(), env: /** @type {NodeJS.ProcessEnv} */ (clean), stdio: "ignore",
    });
    child.once("error", () => resolve());
    child.once("exit", () => resolve());
  });
}

/** Take `saved` when it is free, else the first free gigradar, gigradar-2, ... @param {string | undefined} saved @param {{ url: string, version: string | null }} app @param {string} dir */
async function takeName(saved, app, dir) {
  for (let attempt = 0; ; attempt++) {
    const first = saved && (await pickName(saved, { dir, max: 1 }).catch(() => null));
    const name = first || (await pickName(APP_NAME, { dir }));
    try {
      return await register(name, { ...app, id: crypto.randomUUID(), health: "/healthz", tailnet: TAILNET_MODE }, { dir });
    } catch (e) {
      // Another program took it between the look and the claim.
      if (!(e instanceof NameTakenError) || attempt >= 5) throw e;
    }
  }
}

/**
 * Listen, take the name and serve. `prepare` gets the real port and returns
 * the app's handlers; nothing reaches them before the Host check.
 * @param {{ prepare: (info: { port: number }) => Promise<Handlers>, args?: string[], env?: Env, version?: string | null, log?: (line: string) => void, now?: () => number, frontDoor?: boolean }} options
 */
export async function startDashboard({ prepare, args = [], env = process.env, version = null, log = console.log, now = Date.now, frontDoor = env.GIGRADAR_FRONT_DOOR !== "off" }) {
  const dataDir = installDataDir(env);
  const wanted = fixedPort(args, env, dataDir);
  const saved = readState(dataDir);
  // Decided before Next.js starts, which creates the database of a new install.
  const moving = !saved && !wanted && hasData(dataDir, env);

  /** @type {string | null} */
  let name = null;
  let port = 0;
  /** @type {Handlers | null} */
  let handlers = null;
  /** @type {(h: Handlers) => void} */
  let markReady = () => {};
  const ready = new Promise((resolve) => { markReady = resolve; });
  let dir = "";
  /** @type {Awaited<ReturnType<typeof takeName>> | null} */
  let entry = null;
  // At the tailnet name the helper has checked the front door's proof; this
  // checks that the person is the one whose data GigRadar holds.
  const isOwner = ownerCheck({ env, dataDir, dir: () => dir, name: () => name });
  /** @param {http.IncomingMessage} req */
  const allowedUser = (req) => {
    const user = /** @type {{ tailnetUser?: { login: string, name: string } }} */ (/** @type {unknown} */ (req)).tailnetUser;
    return user ? isOwner(user).catch(() => false) : Promise.resolve(true);
  };

  const server = http.createServer((req, res) => {
    const user = /** @type {{ tailnetUser?: unknown }} */ (/** @type {unknown} */ (req)).tailnetUser;
    if (req.url === "/healthz" && !user) {
      res.writeHead(handlers ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ service: APP_NAME, ok: !!handlers }));
      return;
    }
    // Next.js trusts this header over Host, and nothing in front of us sets it.
    delete req.headers["x-forwarded-host"];
    void allowedUser(req).then((ok) => {
      if (ok) return ready.then((h) => h.request(req, res));
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(NOT_OWNER);
    });
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    delete req.headers["x-forwarded-host"];
    void allowedUser(req).then((ok) => {
      if (ok) return ready.then((h) => h.upgrade(req, socket, head));
      socket.end(`HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(NOT_OWNER)}\r\n\r\n${NOT_OWNER}`);
    });
  });
  // A request at another Host passes only with the front door's proof for this
  // app's own entry (section 9). Every other request loses the headers that
  // say who is asking, so no program on this computer can make them up.
  guardHost(server, (/** @type {string | undefined} */ host, /** @type {http.IncomingMessage} */ req) =>
    fromTailnet(req, { dir, tailnet: entry ? TAILNET_MODE : undefined, id: entry?.id }) || hostAllowed(host, { name, port }));
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  if (wanted && (await portInUse(wanted))) {
    log(`gigradar: port ${wanted} is used by another program, so GigRadar starts on a free port instead.`);
  } else if (wanted) {
    port = await listen(server, wanted).catch(() => {
      log(`gigradar: port ${wanted} cannot be used, so GigRadar starts on a free port instead.`);
      return 0;
    });
  }
  if (!port) port = await listen(server, 0);
  const direct = `http://127.0.0.1:${port}`;

  try {
    handlers = await prepare({ port });
  } catch (e) {
    server.close();
    server.closeAllConnections();
    throw e;
  }
  markReady(handlers);

  try {
    dir = registryDir(env);
    entry = await takeName(saved?.name, { url: direct, version }, dir);
    name = entry.name;
    if (name !== APP_NAME && name !== saved?.name) {
      log(`gigradar: the name ${saved?.name ?? APP_NAME} is in use by another running app, so this one is ${name}.`);
    }
    if (frontDoor) await startFrontDoor(dir, env);
  } catch (e) {
    log(`gigradar: no local name (${e instanceof Error ? e.message : e}). GigRadar still works at its direct address.`);
  }
  const address = () => (entry ? addressFor(entry, { dir }) : { url: direct, direct, named: false });
  const resolves = name ? await dns.lookup(`${name}.localhost`).then(() => true, () => false) : false;

  const oldPort = toPort(env.GIGRADAR_DASHBOARD_PORT) ?? OLD_PORT;
  let oldAddress = moving ? { port: oldPort, until: new Date(now() + OLD_ADDRESS_DAYS * 86_400_000).toISOString() } : saved?.oldAddress ?? null;
  if (oldAddress && !(Date.parse(oldAddress.until) > now())) oldAddress = null;
  const signInPort = moving ? oldPort : saved?.signInPort ?? null;
  const id = entry?.id ?? null;
  try {
    // Read again: another server of this install may have written meanwhile.
    const latest = readState(dataDir);
    writeState(dataDir, {
      schema: 1,
      name: latest?.name ?? name ?? undefined,
      runs: liveRuns([...(latest?.runs ?? []), { name, id, dir, url: direct, pid: process.pid, started: Date.now() }]),
      oldAddress,
      signInPort,
    });
  } catch (e) {
    log(`gigradar: the address could not be saved in ${dataDir} (${e instanceof Error ? e.message : e}).`);
  }

  const redirect = (/** @type {number} */ from) => openOldAddress({
    port: from,
    name: () => name,
    target: (userAgent) => {
      const { url, named } = address();
      return named && !resolves && !browserOpensLocalNames(userAgent) ? direct : url;
    },
  });
  /** @type {{ close: () => void } | null} */
  let old = null;
  if (oldAddress && oldAddress.port !== port && env.GIGRADAR_OLD_ADDRESS !== "off") {
    old = await redirect(oldAddress.port);
    log(old
      ? `gigradar: the old address http://127.0.0.1:${oldAddress.port} leads here until ${oldAddress.until.slice(0, 10)}. Set GIGRADAR_OLD_ADDRESS=off to stop that sooner.`
      : `gigradar: another program has port ${oldAddress.port}, so the old address does not lead here.`);
  }

  // A Google "Web application" client accepts only the exact address it was
  // registered with. An install that moved keeps using its old one for
  // sign-in, and holds that port only while a sign-in is under way.
  /** @type {NodeJS.Timeout | undefined} */
  let release;
  const signIn = {
    port: signInPort && !wanted ? signInPort : port,
    async open() {
      if (signIn.port === port) return;
      if (!old) old = await redirect(signIn.port);
      if (!old) {
        log(`gigradar: another program has port ${signIn.port}, so sign-in uses ${direct}.`);
        signIn.port = port;
        return;
      }
      if (oldAddress && env.GIGRADAR_OLD_ADDRESS !== "off") return;
      clearTimeout(release);
      release = setTimeout(() => { old?.close(); old = null; }, SIGN_IN_HOLD_MS);
      release.unref();
    },
  };

  const shown = address();
  log(`gigradar: open ${shown.url}`);
  if (shown.named) log(`gigradar: direct address ${direct}${resolves ? "" : ` (use it if your browser cannot find ${name}.localhost)`}`);

  // A second chance for an exit that does not go through stop(): both calls
  // are synchronous. After a kill the entry stays, but its process is gone.
  const giveBack = () => {
    if (entry) unregister(entry.name, entry.id, { dir });
    try {
      const latest = readState(dataDir);
      if (latest) writeState(dataDir, { ...latest, runs: liveRuns(latest.runs).filter((run) => run.pid !== process.pid || run.url !== direct) });
    } catch {
      // A run whose process is gone is ignored by readers anyway.
    }
  };
  process.once("exit", giveBack);

  let stopped = false;
  return {
    server, port, direct, name, dir, signIn,
    get address() { return address(); },
    /** Give the name back and close, waiting up to `graceMs` for open requests. */
    async stop(graceMs = 3000) {
      if (stopped) return;
      stopped = true;
      clearTimeout(release);
      old?.close();
      process.off("exit", giveBack);
      giveBack();
      await new Promise((resolve) => {
        const timer = setTimeout(() => { for (const socket of sockets) socket.destroy(); }, graceMs);
        server.close(() => { clearTimeout(timer); resolve(undefined); });
        server.closeIdleConnections();
      });
    },
  };
}

/** The real app, or for the test another Next.js project. @param {boolean} dev @param {string} [root] @returns {(info: { port: number }) => Promise<Handlers>} */
export function nextHandlers(dev, root = ROOT) {
  return async ({ port }) => {
    /** @type {Record<string, string | undefined>} */ (process.env).NODE_ENV = dev ? "development" : "production";
    process.env.PORT = String(port);
    // The packaged app is Next's standalone bundle, which has no next.config.js.
    const required = path.join(root, ".next", "required-server-files.json");
    if (!dev && !fs.existsSync(path.join(root, "next.config.js")) && fs.existsSync(required)) {
      process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(JSON.parse(fs.readFileSync(required, "utf8")).config);
    }
    process.chdir(root);
    const next = createRequire(import.meta.url)("next");
    // Next adds its own upgrade listener to `httpServer`, past the Host
    // check. It gets a server that never listens; upgrades come from ours.
    const app = next({ dev, dir: root, hostname: "127.0.0.1", port, httpServer: http.createServer() });
    await app.prepare();
    // `getUpgradeHandler()` does nothing on a custom server, so hot reload would
    // never connect. This is the handler Next attaches itself.
    const { upgradeHandler } = /** @type {{ upgradeHandler: Handlers["upgrade"] }} */ (/** @type {unknown} */ (app));
    return { request: app.getRequestHandler(), upgrade: upgradeHandler };
  };
}

async function main() {
  const args = process.argv.slice(2);
  const dev = args[0] === "dev";
  if (dev || args[0] === "start") args.shift();
  let version = null;
  try {
    version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version ?? null;
  } catch {
    // Only shown to people; not needed to run.
  }

  /** @type {Awaited<ReturnType<typeof startDashboard>> | null} */
  let app = null;
  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    await app?.stop();
    process.exit(0);
  };
  for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"])) process.on(signal, stop);

  app = await startDashboard({ prepare: nextHandlers(dev), args, version });
  /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis)).__gigradarSignIn = app.signIn;
  console.log(READY_PREFIX + JSON.stringify({ ...app.address, name: app.name }));
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`gigradar: could not start: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
