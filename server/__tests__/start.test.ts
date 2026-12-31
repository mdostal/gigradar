// The local-names contract's own test list (mdostal/vulcan
// docs/local-names.md, test/local-names.test.mjs), run against GigRadar's
// server, and the move-over from a fixed port. Everything is on loopback, in
// temporary folders and on ports the system picked.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { control } from "../../vendor/local-names/control.mjs";
import { pidAlive, readEntry, register } from "../../vendor/local-names/registry.mjs";
import { dashboardAddress, installDataDir, ownEntry, readState, writeState } from "../address.mjs";
import { fixedPort, OLD_ADDRESS_DAYS, startDashboard } from "../start.mjs";
import { getInstallDataDir } from "../../src/lib/store/path";

type Env = Record<string, string | undefined>;
type App = Awaited<ReturnType<typeof startDashboard>>;
type Reply = { status: number; body: string; headers: http.IncomingHttpHeaders };

const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
const DAY = 86_400_000;

let root: string;
let env: Env;
let log: string[];
let closers: Array<() => unknown>;

/** A second install on the same computer: its own data, the same names folder. */
function install(id: string): Env {
  const data = path.join(root, id);
  fs.mkdirSync(path.join(data, "gigradar"), { recursive: true });
  return { ...env, XDG_DATA_HOME: data };
}

beforeEach(() => {
  // Short: the front door's control socket path has a limit of about 100 characters.
  root = fs.mkdtempSync(path.join("/tmp", "gr-"));
  env = {
    HOME: root, PATH: process.env.PATH,
    XDG_DATA_HOME: path.join(root, "one"), LOCAL_NAMES_DIR: path.join(root, "names"),
  };
  log = [];
  closers = [];
});
afterEach(async () => {
  for (const close of closers.reverse()) await close();
  await control("stop", path.join(root, "names")).catch(() => null);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Stands in for Next.js: says what it was asked, streams, and echoes upgrades. */
const seen: { releaseStream?: () => void } = {};
const prepare = async () => ({
  request: (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      seen.releaseStream = () => res.end("data: second\n\n");
      return;
    }
    res.end(JSON.stringify({ path: req.url, host: req.headers.host, forwarded: req.headers["x-forwarded-host"] ?? null }));
  },
  upgrade: (_req: http.IncomingMessage, socket: import("node:stream").Duplex) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(String(d).toUpperCase()));
  },
});

async function start(options: Partial<Parameters<typeof startDashboard>[0]> = {}): Promise<App> {
  const app = await startDashboard({ prepare, env, log: (line: string) => log.push(line), frontDoor: false, ...options });
  closers.push(() => app.stop(0));
  return app;
}

function get(port: number, options: { host?: string; path?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1", port, path: options.path ?? "/", agent: false,
      headers: { host: options.host ?? `127.0.0.1:${port}`, ...options.headers },
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** First line of the answer to an upgrade request, then the echo of "hello". */
function upgrade(port: number, host: string): Promise<{ first: string; echo: string | null }> {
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
    socket.write(`GET /_next/webpack-hmr HTTP/1.1\r\nhost: ${host}\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n`);
  });
}

/** Some other program on a port of its own. */
async function otherProgram(port = 0): Promise<number> {
  const server = http.createServer((_req, res) => res.end("other program"));
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  closers.push(() => { server.close(); server.closeAllConnections(); });
  return (server.address() as net.AddressInfo).port;
}
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.on("exit", resolve));
  return child.pid!;
}
/** An install from before local names: it has data and no saved address. */
function useOldInstall(of: Env = env): string {
  const dir = installDataDir(of);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), "{}");
  return dir;
}

describe("the port", () => {
  it("is picked by the system and differs between two installs", async () => {
    const [a, b] = [await start(), await start({ env: install("two") })];
    expect(a.port).not.toBe(3000);
    expect(a.port).not.toBe(b.port);
    expect(JSON.parse((await get(a.port, { path: "/x?y=1" })).body).path).toBe("/x?y=1");
  });

  it("only listens on this computer", async () => {
    const app = await start();
    expect((app.server.address() as net.AddressInfo).address).toBe("127.0.0.1");
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4");
    if (lan) {
      const refused = await new Promise((resolve) => {
        const socket = net.connect(app.port, lan.address, () => { socket.destroy(); resolve(false); });
        socket.on("error", () => resolve(true));
      });
      expect(refused).toBe(true);
    }
  });

  it("can be fixed by the owner: --port, then GIGRADAR_PORT, then .env, then PORT", () => {
    const dir = path.join(root, "data");
    fs.mkdirSync(dir);
    expect(fixedPort([], {}, dir)).toBeNull();
    expect(fixedPort([], { PORT: "4001" }, dir)).toBe(4001);
    fs.writeFileSync(path.join(dir, ".env"), "GIGRADAR_PORT=4002\n");
    expect(fixedPort([], { PORT: "4001" }, dir)).toBe(4002);
    expect(fixedPort([], { GIGRADAR_PORT: "4003" }, dir)).toBe(4003);
    expect(fixedPort(["--port", "4004"], { GIGRADAR_PORT: "4003" }, dir)).toBe(4004);
    expect(fixedPort(["-p=4005"], {}, dir)).toBe(4005);
    expect(fixedPort(["--port", "0"], { PORT: "4001" }, dir)).toBeNull();
    expect(() => fixedPort(["--port", "many"], {}, dir)).toThrow(/not a port/);
    expect(() => fixedPort(["-H", "0.0.0.0"], {}, dir)).toThrow(/unknown option/);
  });

  it("falls back to a free one, and says so, when the fixed one is taken", async () => {
    const taken = await otherProgram();
    const app = await start({ args: ["--port", String(taken)] });
    expect(app.port).not.toBe(taken);
    expect(log.join("\n")).toContain(`port ${taken} is used by another program`);
    expect((await get(taken)).body).toBe("other program");
  });
});

describe("the name", () => {
  it("is gigradar, is listed while the server runs, and is given back on stop", async () => {
    const app = await start();
    expect(app.name).toBe("gigradar");
    expect(readEntry("gigradar", { dir: app.dir })).toMatchObject({ url: app.direct, pid: process.pid });
    if (process.platform !== "win32") {
      expect(fs.statSync(app.dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(app.dir, "gigradar.json")).mode & 0o777).toBe(0o600);
    }
    await app.stop(0);
    expect(readEntry("gigradar", { dir: app.dir })).toBeNull();
    expect(dashboardAddress(env)).toBeNull();
  });

  it("is the same at the next start, also for a second install", async () => {
    const second = install("two");
    const a = await start();
    const b = await start({ env: second });
    expect([a.name, b.name]).toEqual(["gigradar", "gigradar-2"]);
    await a.stop(0);
    await b.stop(0);
    expect((await start({ env: second })).name).toBe("gigradar-2");
    expect((await start()).name).toBe("gigradar");
  });

  it("comes with an id that stays the same, so a connected app knows this install again", async () => {
    const first = await start({ version: "1.0.0" });
    const own = ownEntry(env)!;
    expect(own).toEqual({ id: readEntry("gigradar", { dir: first.dir })!.id, name: "gigradar", version: "1.0.0" });
    // A second server of the same install is told apart from the first.
    const beside = await start();
    expect(readEntry(beside.name!, { dir: beside.dir })!.id).not.toBe(own.id);
    expect(ownEntry(env)).toEqual(own);
    const other = install("two");
    await start({ env: other });
    expect(ownEntry(other)!.id).not.toBe(own.id);
    await beside.stop(0);
    await first.stop(0);
    expect(ownEntry(env)).toBeNull();
    await start({ version: "1.1.0" });
    expect(ownEntry(env)).toEqual({ ...own, version: "1.1.0" });
  });

  it("is taken over from an entry a crash left behind", async () => {
    const dir = env.LOCAL_NAMES_DIR!;
    await register("gigradar", { url: "http://127.0.0.1:9", id: "crashed", pid: process.pid, health: "/healthz" }, { dir });
    const file = path.join(dir, "gigradar.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), pid: await deadPid() }), { mode: 0o600 });
    expect((await start()).name).toBe("gigradar");
  });

  it("is not needed: without a usable names folder the direct address works", async () => {
    const file = path.join(root, "a-file");
    fs.writeFileSync(file, "");
    const app = await start({ env: { ...env, LOCAL_NAMES_DIR: path.join(file, "names") } });
    expect(app.name).toBeNull();
    expect(app.address).toMatchObject({ url: app.direct, named: false });
    expect((await get(app.port)).status).toBe(200);
    expect(dashboardAddress(env)?.url).toBe(app.direct);
  });
});

describe("the Host check", () => {
  it("accepts this app's names and refuses every other", async () => {
    const app = await start();
    const p = app.port;
    for (const host of ["gigradar.localhost", "gigradar.localhost:47080", "GigRadar.LocalHost.", `127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]) {
      expect((await get(p, { host })).status, host).toBe(200);
      expect((await upgrade(p, host)).echo, host).toBe("HELLO");
    }
    for (const host of ["evil.example", `evil.example:${p}`, "gigradar.localhost.evil.example", "other.localhost", "gigradar-2.localhost", "127.0.0.1:1", "localhost", `0.0.0.0:${p}`]) {
      const reply = await get(p, { host });
      expect(reply.status, host).toBe(421);
      expect(reply.body, host).not.toContain("path");
      expect((await get(p, { host, path: "/healthz" })).status, host).toBe(421);
      expect((await upgrade(p, host)).first, host).toContain("421");
    }
  });

  it("does not let X-Forwarded-Host reach the app", async () => {
    const app = await start();
    const reply = await get(app.port, { headers: { "x-forwarded-host": "evil.example" } });
    expect(JSON.parse(reply.body).forwarded).toBeNull();
  });
});

describe("while it starts", () => {
  it("answers /healthz with 503 until the app is ready", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let port = 0;
    const starting = start({ prepare: async (info) => { port = info.port; await held; return prepare(); } });
    while (!port) await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await get(port, { path: "/healthz" })).status).toBe(503);
    const early = get(port, { path: "/early" });
    release();
    await starting;
    expect((await early).body).toContain("/early");
    expect(JSON.parse((await get(port, { path: "/healthz" })).body)).toEqual({ service: "gigradar", ok: true });
  });

  it("closes the port when the app cannot start", async () => {
    let port = 0;
    await expect(start({ prepare: async (info) => { port = info.port; throw new Error("no build"); } })).rejects.toThrow("no build");
    await expect(get(port)).rejects.toThrow();
  });
});

describe("the shared front door", () => {
  const byName = async (doorPort: number, name: string, p = "/") => get(doorPort, { host: `${name}.localhost:${doorPort}`, path: p });

  it("starts with the first app, serves two installs beside another program, streams, upgrades and refuses foreign Hosts", async () => {
    const doorPort = await freePort();
    env.LOCAL_NAMES_PORT = String(doorPort);
    const other = await otherProgram();
    const a = await start({ frontDoor: true });
    const b = await start({ env: { ...install("two") }, frontDoor: true });
    expect(a.address).toMatchObject({ url: `http://gigradar.localhost:${doorPort}`, named: true, direct: a.direct });
    expect(b.address.url).toBe(`http://gigradar-2.localhost:${doorPort}`);
    expect(dashboardAddress(env)).toMatchObject({ url: a.address.url, direct: a.direct, name: "gigradar", pid: process.pid });

    expect((await byName(doorPort, "gigradar", "/gigs?q=1")).body).toContain('"/gigs?q=1"');
    expect((await byName(doorPort, "gigradar-2")).status).toBe(200);
    expect((await get(other)).body).toBe("other program");
    expect((await get(doorPort, { host: "evil.example" })).status).toBe(421);
    expect((await upgrade(doorPort, `gigradar.localhost:${doorPort}`)).echo).toBe("HELLO");

    const streamed = await new Promise<string>((resolve, reject) => {
      http.get({ hostname: "127.0.0.1", port: doorPort, path: "/stream", agent: false, headers: { host: `gigradar.localhost:${doorPort}` } }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (d) => {
          text += d;
          // Only the arrival of the first part lets the second one go.
          if (text === "data: first\n\n") seen.releaseStream?.();
        });
        res.on("end", () => resolve(text));
      }).on("error", reject);
    });
    expect(streamed).toBe("data: first\n\ndata: second\n\n");

    // Stopping the door leaves both open at their direct address.
    await control("stop", a.dir);
    expect((await get(a.port)).status).toBe(200);
    expect(a.address.url).toBe(a.direct);
  });

  it("outlives the app, because it serves others too", async () => {
    env.LOCAL_NAMES_PORT = String(await freePort());
    const app = await start({ frontDoor: true });
    const door = await control("status", app.dir);
    await app.stop(0);
    expect(door.pid).not.toBe(process.pid);
    expect(pidAlive(door.pid)).toBe(true);
  });
});

describe("an install that used a fixed port", () => {
  it("moves over by itself, keeps its data, and the old address leads to the new one", async () => {
    const dir = useOldInstall();
    const old = await freePort();
    env.GIGRADAR_DASHBOARD_PORT = String(old);
    env.LOCAL_NAMES_PORT = String(await freePort());
    const app = await start({ frontDoor: true });

    expect(app.port).not.toBe(old);
    expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).toBe("{}");
    const reply = await get(old, { path: "/gigs/a%2Fb?tab=draft", headers: { "user-agent": CHROME } });
    expect(reply.status).toBe(307);
    expect(reply.headers.location).toBe(`${app.address.url}/gigs/a%2Fb?tab=draft`);
    expect((await get(old, { host: `localhost:${old}`, headers: { "user-agent": CHROME } })).status).toBe(307);
    expect((await get(old, { host: "evil.example" })).status).toBe(421);
    // Never sends the browser to another server.
    expect((await get(old, { path: "//evil.example", headers: { "user-agent": CHROME } })).headers.location).toBe(`${app.address.url}//evil.example`);
    expect(log.join("\n")).toContain("the old address");
    await app.stop(0);
    await expect(get(old)).rejects.toThrow();
  });

  it("is told apart from a new install, which never opens the old port", async () => {
    const old = await freePort();
    env.GIGRADAR_DASHBOARD_PORT = String(old);
    const app = await start();
    await expect(get(old)).rejects.toThrow();
    expect(readState(installDataDir(env))?.oldAddress ?? null).toBeNull();
    expect(app.signIn.port).toBe(app.port);
  });

  it(`redirects for ${OLD_ADDRESS_DAYS} days over later starts, then stops`, async () => {
    const dir = useOldInstall();
    const old = await freePort();
    env.GIGRADAR_DASHBOARD_PORT = String(old);
    const t0 = Date.now();
    await (await start({ now: () => t0 })).stop(0);

    const later = await start({ now: () => t0 + (OLD_ADDRESS_DAYS - 1) * DAY });
    expect((await get(old)).status).toBe(307);
    await later.stop(0);
    await start({ now: () => t0 + (OLD_ADDRESS_DAYS + 1) * DAY });
    await expect(get(old)).rejects.toThrow();
    expect(readState(dir)?.oldAddress).toBeNull();
  });

  it("can end the redirect early", async () => {
    useOldInstall();
    const old = await freePort();
    Object.assign(env, { GIGRADAR_DASHBOARD_PORT: String(old), GIGRADAR_OLD_ADDRESS: "off" });
    await start();
    await expect(get(old)).rejects.toThrow();
  });

  it("leaves the old port alone when another program has it", async () => {
    useOldInstall();
    const old = await otherProgram();
    env.GIGRADAR_DASHBOARD_PORT = String(old);
    const app = await start();
    expect((await get(old)).body).toBe("other program");
    expect((await get(app.port)).status).toBe(200);
    expect(log.join("\n")).toContain(`another program has port ${old}`);
  });

  it("does not move when the owner fixed the port on purpose", async () => {
    useOldInstall();
    const port = await freePort();
    const app = await start({ args: ["--port", String(port)] });
    expect(app.port).toBe(port);
    expect(readState(installDataDir(env))?.oldAddress ?? null).toBeNull();
  });

  it("opens its registered sign-in address again after the redirect ended", async () => {
    const dir = useOldInstall();
    const old = await freePort();
    writeState(dir, { schema: 1, name: "gigradar", oldAddress: { port: old, until: "2020-01-01T00:00:00.000Z" }, signInPort: old });
    const app = await start();
    await expect(get(old)).rejects.toThrow();
    await app.signIn.open();
    expect(app.signIn.port).toBe(old);
    expect((await get(old, { path: "/api/oauth/google/callback?code=c&state=s" })).headers.location)
      .toMatch(/\/api\/oauth\/google\/callback\?code=c&state=s$/);
  });

  it("signs in on the current port when another program has the registered one", async () => {
    const dir = useOldInstall();
    const old = await otherProgram();
    writeState(dir, { schema: 1, name: "gigradar", oldAddress: null, signInPort: old });
    const app = await start();
    await app.signIn.open();
    expect(app.signIn.port).toBe(app.port);
  });
});

describe("the lookup other programs use", () => {
  it("reads the install's own data directory, like the store does", () => {
    expect(installDataDir()).toBe(getInstallDataDir());
    expect(installDataDir({ XDG_DATA_HOME: "/x" })).toBe(path.join("/x", "gigradar"));
  });

  it("still finds a running server after the names folder was cleared, as at logout", async () => {
    const app = await start();
    fs.rmSync(path.join(root, "names"), { recursive: true });
    expect(dashboardAddress(env)).toMatchObject({ url: app.direct, direct: app.direct, named: false, pid: process.pid });
  });

  it("keeps a running server when a later one of this install took the freed name", async () => {
    const first = await start();
    fs.rmSync(path.join(root, "names"), { recursive: true });
    const second = await start();
    expect(second.name).toBe("gigradar");
    expect(readState(installDataDir(env))!.runs!.map((run) => run.url)).toEqual([first.direct, second.direct]);
    expect(dashboardAddress(env)).toMatchObject({ direct: second.direct, name: "gigradar" });
    await second.stop(0);
    expect(dashboardAddress(env)).toMatchObject({ url: first.direct, name: null });
  });

  it("trusts the name's own entry over the clock, which may jump", async () => {
    const app = await start();
    const dir = installDataDir(env);
    const state = readState(dir)!;
    writeState(dir, { ...state, runs: [{ ...state.runs![0], started: 1 }] });
    expect(dashboardAddress(env)).toMatchObject({ direct: app.direct, name: "gigradar" });
  });

  it("ignores a server from before the computer started", async () => {
    await start();
    fs.rmSync(path.join(root, "names"), { recursive: true });
    const dir = installDataDir(env);
    const state = readState(dir)!;
    writeState(dir, { ...state, runs: [{ ...state.runs![0], started: 1 }] });
    expect(dashboardAddress(env)).toBeNull();
  });

  it("says so when the name is in use and another one is taken", async () => {
    await start();
    log.length = 0;
    await start({ env: install("two") });
    expect(log.join("\n")).toContain("the name gigradar is in use by another running app, so this one is gigradar-2");
  });

  it("ignores a server whose process is gone or whose name another program took", async () => {
    const app = await start();
    const dir = installDataDir(env);
    const state = readState(dir)!;
    const run = state.runs![0];
    writeState(dir, { ...state, runs: [{ ...run, pid: await deadPid() }] });
    expect(dashboardAddress(env)).toBeNull();
    writeState(dir, { ...state, runs: [{ ...run, id: "someone-else" }] });
    expect(dashboardAddress(env)).toBeNull();
    writeState(dir, state);
    expect(dashboardAddress(env)?.direct).toBe(app.direct);
  });

  it("survives a damaged state file", async () => {
    const dir = installDataDir(env);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "local-address.json"), "{ not json");
    expect(dashboardAddress(env)).toBeNull();
    expect((await start()).name).toBe("gigradar");
  });
});
