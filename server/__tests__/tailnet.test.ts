// GigRadar at its tailnet name (PANT-4812; mdostal/vulcan docs/local-names.md
// section 9). The front door is played by the test: it signs requests with the
// same key and the same proof the real one sends. Everything is on loopback, in
// temporary folders and on ports the system picked.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEntry } from "../../vendor/local-names/registry.mjs";
import { proofKey, signProof } from "../../vendor/local-names/tailnet-settings.mjs";
import { installDataDir } from "../address.mjs";
import { startDashboard } from "../start.mjs";

type Env = Record<string, string | undefined>;
type App = Awaited<ReturnType<typeof startDashboard>>;
type Reply = { status: number; body: string };

const TAILNET_HOST = "gigradar.example-tailnet.ts.net";
const OWNER = "owner@example.com";
const FRIEND = "friend@example.com";

let root: string;
let names: string;
let env: Env;
let log: string[];
let closers: Array<() => unknown>;

beforeEach(() => {
  // Short: a control socket path has a limit of about 100 characters.
  root = fs.mkdtempSync(path.join("/tmp", "grt-"));
  names = path.join(root, "names");
  env = { HOME: root, PATH: process.env.PATH, XDG_DATA_HOME: path.join(root, "data"), LOCAL_NAMES_DIR: names };
  log = [];
  closers = [];
});
afterEach(async () => {
  for (const close of closers.reverse()) await close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Stands in for Next.js: says what it was asked, and echoes upgrades. */
const prepare = async () => ({
  request: (req: http.IncomingMessage, res: http.ServerResponse) => {
    const identity = Object.keys(req.headers).filter((h) => /^(?:tailscale|x-local-names)[-_]/i.test(h)).sort();
    res.end(JSON.stringify({ path: req.url, login: req.headers["tailscale-user-login"] ?? null, identity }));
  },
  upgrade: (_req: http.IncomingMessage, socket: import("node:stream").Duplex) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(String(d).toUpperCase()));
  },
});

async function start(extra: Env = {}): Promise<App> {
  const app = await startDashboard({ prepare, env: { ...env, ...extra }, log: (line: string) => log.push(line), frontDoor: false });
  closers.push(() => app.stop(0));
  return app;
}

/** The headers the front door adds for `login` at this app's tailnet name. */
function fromFrontDoor(app: App, login: string, options: { id?: string; at?: number; key?: string } = {}): Record<string, string> {
  const key = options.key ?? proofKey(names, { create: true });
  const id = options.id ?? readEntry(app.name!, { dir: names })!.id;
  const name = "Some Person";
  return {
    "tailscale-user-login": login,
    "tailscale-user-name": name,
    "x-local-names-proof": signProof(key, { id, login, name }, options.at),
  };
}

function get(port: number, options: { host?: string; path?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1", port, path: options.path ?? "/", agent: false,
      headers: { host: options.host ?? TAILNET_HOST, ...options.headers },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** First line of the answer to an upgrade request, then the echo of "hello". */
function upgrade(port: number, headers: Record<string, string> = {}, host = TAILNET_HOST): Promise<{ first: string; echo: string | null }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let first: string | null = null;
    socket.setTimeout(5000, () => socket.destroy(new Error("no answer to the upgrade")));
    socket.on("error", reject);
    socket.on("data", (d) => {
      if (first === null) {
        first = String(d).split("\r\n")[0];
        if (!first.includes("101")) { socket.destroy(); resolve({ first, echo: null }); return; }
        socket.write("hello");
        return;
      }
      socket.destroy();
      resolve({ first, echo: String(d) });
    });
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    socket.write(`GET /_next/webpack-hmr HTTP/1.1\r\nhost: ${host}\r\nupgrade: websocket\r\nconnection: Upgrade\r\norigin: https://${TAILNET_HOST}\r\n${extra}\r\n`);
  });
}

/** Plays the front door's control socket: reports who signed in each app's device. */
async function frontDoorReports(apps: Array<{ name: string; owner: string | null }>): Promise<void> {
  fs.mkdirSync(names, { recursive: true, mode: 0o700 });
  const server = net.createServer((socket) => {
    socket.once("data", (d) => {
      const tailnet = String(d) === "tailnet" ? { tailnet: { apps: apps.map((a) => ({ ...a, on: true, state: "ready" })) } } : {};
      socket.end(JSON.stringify({ port: 47080, ...tailnet }));
    });
  });
  await new Promise<void>((resolve) => server.listen(path.join(names, ".fd"), resolve));
  closers.push(() => new Promise((resolve) => server.close(resolve)));
}

describe("the tailnet Host without the front door's proof", () => {
  it("is refused on a page", async () => {
    const app = await start({ GIGRADAR_TAILNET_OWNER: OWNER });
    expect((await get(app.port, { path: "/" })).status).toBe(421);
    // Saying who you are is not a proof.
    expect((await get(app.port, { path: "/", headers: { "tailscale-user-login": OWNER } })).status).toBe(421);
  });

  it("is refused on an API route", async () => {
    const app = await start({ GIGRADAR_TAILNET_OWNER: OWNER });
    expect((await get(app.port, { path: "/api/gigs" })).status).toBe(421);
    expect((await get(app.port, { path: "/api/gigs", headers: { "tailscale-user-login": OWNER, "x-local-names-proof": "v1.1.abc" } })).status).toBe(421);
  });

  it("is refused on an upgrade", async () => {
    const app = await start({ GIGRADAR_TAILNET_OWNER: OWNER });
    expect((await upgrade(app.port)).first).toContain("421");
    expect((await upgrade(app.port, { "tailscale-user-login": OWNER })).first).toContain("421");
  });

  it("is refused with a proof made for another app, with another key, or too old", async () => {
    const app = await start({ GIGRADAR_TAILNET_OWNER: OWNER });
    const other = "0".repeat(64);
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER, { id: "another-app" }) })).status).toBe(421);
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER, { key: other }) })).status).toBe(421);
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER, { at: Math.floor(Date.now() / 1000) - 120 }) })).status).toBe(421);
    // A proof for one person says nothing about another.
    const headers = { ...fromFrontDoor(app, FRIEND), "tailscale-user-login": OWNER };
    expect((await get(app.port, { headers })).status).toBe(421);
  });
});

describe("a tailnet person with the front door's proof", () => {
  it("gets in when they are the owner the person set, on pages, API routes and upgrades", async () => {
    const app = await start({ GIGRADAR_TAILNET_OWNER: OWNER.toUpperCase() });
    const page = await get(app.port, { headers: fromFrontDoor(app, OWNER) });
    expect(page.status).toBe(200);
    // The app is told who is asking; the proof itself is never passed on.
    expect(JSON.parse(page.body)).toMatchObject({ login: OWNER, identity: ["tailscale-user-login", "tailscale-user-name"] });
    expect((await get(app.port, { path: "/api/gigs", headers: fromFrontDoor(app, OWNER) })).status).toBe(200);
    expect(await upgrade(app.port, fromFrontDoor(app, OWNER))).toEqual({ first: "HTTP/1.1 101 Switching Protocols", echo: "HELLO" });
  });

  it("is refused when it is another login the front door let in, on pages, API routes and upgrades", async () => {
    const app = await start({ GIGRADAR_TAILNET_OWNER: OWNER });
    const page = await get(app.port, { headers: fromFrontDoor(app, FRIEND) });
    expect(page.status).toBe(403);
    expect(page.body).toContain("another person's data");
    expect((await get(app.port, { path: "/api/gigs", headers: fromFrontDoor(app, FRIEND) })).status).toBe(403);
    expect((await get(app.port, { path: "/healthz", headers: fromFrontDoor(app, FRIEND) })).status).toBe(403);
    expect((await upgrade(app.port, fromFrontDoor(app, FRIEND))).first).toContain("403");
  });

  it("reads the owner from the data directory's .env", async () => {
    fs.mkdirSync(installDataDir(env), { recursive: true });
    fs.writeFileSync(path.join(installDataDir(env), ".env"), `GIGRADAR_TAILNET_OWNER=${OWNER}\n`);
    const app = await start();
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER) })).status).toBe(200);
    expect((await get(app.port, { headers: fromFrontDoor(app, FRIEND) })).status).toBe(403);
  });

  it("without a set owner, gets in only as the login that signed in GigRadar's device", async () => {
    await frontDoorReports([{ name: "gigradar", owner: OWNER }, { name: "other-app", owner: FRIEND }]);
    const app = await start();
    expect(app.name).toBe("gigradar");
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER) })).status).toBe(200);
    expect((await get(app.port, { headers: fromFrontDoor(app, FRIEND) })).status).toBe(403);
    expect((await upgrade(app.port, fromFrontDoor(app, FRIEND))).first).toContain("403");
  });

  it("is refused by everybody when nobody is known as the owner", async () => {
    // A device signed in with a tagged key has no person behind it.
    await frontDoorReports([{ name: "gigradar", owner: null }]);
    const app = await start();
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER) })).status).toBe(403);
  });

  it("lets nobody in when the set owner is not one login, even the device's owner", async () => {
    await frontDoorReports([{ name: "gigradar", owner: OWNER }]);
    const app = await start({ GIGRADAR_TAILNET_OWNER: `${OWNER},${FRIEND}` });
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER) })).status).toBe(403);
    expect((await get(app.port, { headers: fromFrontDoor(app, FRIEND) })).status).toBe(403);
  });

  it("treats an empty owner in the environment as not set and reads the .env", async () => {
    fs.mkdirSync(installDataDir(env), { recursive: true });
    fs.writeFileSync(path.join(installDataDir(env), ".env"), `GIGRADAR_TAILNET_OWNER=${OWNER}\n`);
    const app = await start({ GIGRADAR_TAILNET_OWNER: "" });
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER) })).status).toBe(200);
    expect((await get(app.port, { headers: fromFrontDoor(app, FRIEND) })).status).toBe(403);
  });

  it("is refused when the front door does not answer about the owner", async () => {
    const app = await start();
    expect((await get(app.port, { headers: fromFrontDoor(app, OWNER) })).status).toBe(403);
  });
});

describe("GigRadar with tailnet names", () => {
  it("still listens on loopback only and opts in as an identity app", async () => {
    const app = await start();
    expect((app.server.address() as net.AddressInfo).address).toBe("127.0.0.1");
    expect(readEntry(app.name!, { dir: names })).toMatchObject({ tailnet: "identity", url: `http://127.0.0.1:${app.port}` });
  });

  it("removes identity headers some other program made up on a local request", async () => {
    const app = await start({ GIGRADAR_TAILNET_OWNER: OWNER });
    const reply = await get(app.port, {
      host: `127.0.0.1:${app.port}`,
      headers: { "tailscale-user-login": OWNER, "tailscale_user_name": "x", "x-local-names-proof": "v1.1.abc" },
    });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ login: null, identity: [] });
  });

  it("starts as before without Tailscale, and says nothing about it", async () => {
    const app = await start();
    expect((await get(app.port, { host: `127.0.0.1:${app.port}` })).status).toBe(200);
    expect(log.join("\n")).not.toMatch(/tailnet|tailscale/i);
  });
});
