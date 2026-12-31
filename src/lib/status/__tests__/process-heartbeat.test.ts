// Real child processes: how a program ends, a locked store, and the MCP server over stdio.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, DEFAULT_BUSY_TIMEOUT_MS, getDb } from "../../store/db.js";
import { listProcessInstances, writeProcessInstance } from "../../store/process-runtime.js";
import { PROCESS_HEARTBEAT_MS, resetCodeFreshnessCache, setCurrentClientName, startProcessHeartbeat } from "../code-freshness.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const FIXTURE = path.join(ROOT, "src/lib/status/__tests__/fixtures/heartbeat-process.ts");
const NODE = ["--experimental-sqlite", "--import", "tsx"];
const TSX_CLI = [path.join(ROOT, "node_modules/tsx/dist/cli.mjs")];
const SLOW = 120_000;

let tmp: string;
const children: ChildProcessWithoutNullStreams[] = [];
const rows = (sinceMs = 0) => listProcessInstances(new Date(sinceMs).toISOString());

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-heartbeat-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmp, "gigs.db"));
  resetCodeFreshnessCache();
  getDb();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGKILL");
    await once(child, "close");
  }
  resetCodeFreshnessCache();
  closeDb();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function start(args: string[], cwd = ROOT) {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, XDG_DATA_HOME: tmp, XDG_CONFIG_HOME: tmp } });
  children.push(child);
  return child;
}

async function startFixture(mode: string, launcher = NODE) {
  const child = start([...launcher, FIXTURE, mode]);
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  await Promise.race([once(child.stdout, "data"), once(child, "close").then(() => { throw new Error(`fixture ended early: ${stderr}`); })]);
  return child;
}

async function ending(child: ChildProcessWithoutNullStreams, end: () => void) {
  const closed = once(child, "close");
  end();
  const [code, signal] = await closed;
  return { code, signal };
}

describe("how a program ends", () => {
  it.each([["node", NODE], ["the tsx command", TSX_CLI]] as const)("removes its row and keeps the exit code of a program without a heartbeat, under %s", async (_name, launcher) => {
    for (const end of ["stdin", "SIGTERM", "SIGINT"] as const) {
      const results = [];
      for (const mode of ["plain", "heartbeat"]) {
        const child = await startFixture(mode, [...launcher]);
        expect(rows()).toHaveLength(mode === "heartbeat" ? 1 : 0);
        results.push(await ending(child, () => (end === "stdin" ? child.stdin.end() : child.kill(end))));
        expect(rows(), `${mode} ${end}`).toEqual([]);
      }
      expect(results[1], end).toEqual(results[0]);
    }
  }, SLOW);

  it("leaves the end to a program that handles the signal itself", async () => {
    for (const mode of ["plain-slow", "heartbeat-slow"]) {
      const child = await startFixture(mode);
      expect(await ending(child, () => child.kill("SIGTERM"))).toEqual({ code: 7, signal: null });
      expect(rows()).toEqual([]);
    }
  }, SLOW);

  it("does not count a killed program two minutes after its last sign of life", async () => {
    const child = await startFixture("heartbeat");
    await ending(child, () => child.kill("SIGKILL"));
    expect(rows()).toHaveLength(1);
    const lastSeen = Date.parse(String(getDb().prepare("SELECT last_seen_at AS at FROM process_instances").get()!.at));
    const { evaluateCodeFreshness } = await import("../code-freshness.js");
    const listed = (ms: number) => evaluateCodeFreshness({ includeRemote: false, now: () => lastSeen + ms }).processes.length;
    expect([listed(119_000), listed(120_000)]).toEqual([1, 0]);
  }, SLOW);
});

describe("the sign of life", () => {
  const lastSeen = () => String(getDb().prepare("SELECT last_seen_at AS at FROM process_instances").get()?.at);

  it("is renewed every 30 seconds, comes back after its row was removed, and ends with the reset", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-14T10:00:00.000Z"), toFake: ["setInterval", "clearInterval", "Date"] });
    startProcessHeartbeat("scheduler");
    startProcessHeartbeat("scheduler");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30_000);
    expect(lastSeen()).toBe("2026-12-14T10:00:30.000Z");
    getDb().exec("DELETE FROM process_instances");
    vi.advanceTimersByTime(30_000);
    expect(lastSeen()).toBe("2026-12-14T10:01:00.000Z");
    const listeners = process.listenerCount("SIGTERM");
    resetCodeFreshnessCache();
    expect(vi.getTimerCount()).toBe(0);
    expect(process.listenerCount("SIGTERM")).toBe(listeners - 1);
  });

  it("deletes rows not seen for a day when it starts, and no newer ones", () => {
    const now = Date.now();
    for (const [id, hours] of [["gone", 25], ["recent", 23]] as const) {
      writeProcessInstance({ id, role: "mcp", copyId: "c", version: "1", commit: null, startedAt: new Date(now).toISOString(), launchMode: "terminal", packaged: false, pid: 1, clientName: null }, new Date(now - hours * 3_600_000).toISOString());
    }
    startProcessHeartbeat("scheduler");
    expect(rows().map((row) => row.id)).toEqual(expect.arrayContaining(["recent"]));
    expect(rows().map((row) => row.id)).not.toContain("gone");
  });

  it("holds the program up far less than the store's usual wait when another writer has the store, and the next beat works", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    startProcessHeartbeat("mcp");
    const before = lastSeen();
    const locker = await startFixture("lock");
    const error = vi.spyOn(console, "error");
    const held = [1, 2, 3].map(() => {
      const from = performance.now();
      vi.advanceTimersByTime(PROCESS_HEARTBEAT_MS);
      return performance.now() - from;
    });
    expect(lastSeen()).toBe(before);
    // A beat waits 50 ms for the store, not the usual 5 seconds. The bound sits
    // between the two, with room for a busy machine: a loaded host took over
    // 300 ms for the 50 ms wait, and a fixed 200 ms made the test flaky.
    // The best of three, for the same reason.
    expect(Math.min(...held)).toBeLessThan(DEFAULT_BUSY_TIMEOUT_MS / 5);
    expect(error).not.toHaveBeenCalled();
    await ending(locker, () => locker.stdin.end());
    vi.advanceTimersByTime(PROCESS_HEARTBEAT_MS);
    expect(lastSeen() > before).toBe(true);
  }, SLOW);

  it("writes the client's name at once", () => {
    startProcessHeartbeat("mcp");
    setCurrentClientName("client-one");
    expect(rows()).toEqual([expect.objectContaining({ role: "mcp", clientName: "client-one", pid: process.pid })]);
  });
});

/** A second folder with the same code and its own commit, like a second install on one store. */
function makeCopy(name: string) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  for (const folder of ["src", "server", "vendor"]) fs.cpSync(path.join(ROOT, folder), path.join(dir, folder), { recursive: true });
  for (const file of ["package.json", "tsconfig.json", "plugins.manifest.json"]) fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const commit = (message: string) => (git("commit", "-q", "--allow-empty", "--no-verify", "-m", message), git("rev-parse", "--short=12", "HEAD"));
  git("init", "-q");
  return { dir, commit, first: commit(name) };
}

/** The real server over stdio, as a client starts it. Every line on stdout is kept. */
async function startMcp(cwd: string, clientName: string) {
  const child = start([...NODE, "src/mcp/server.ts"], cwd);
  const lines: string[] = [];
  let rest = "";
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.on("data", (d) => {
    const parts = (rest + d).split("\n");
    rest = parts.pop()!;
    lines.push(...parts);
    child.stdout.emit("lines");
  });
  let id = 0;
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = async (method: string, params: object) => {
    const want = ++id;
    send({ id: want, method, params });
    for (;;) {
      const reply = lines.map((line) => JSON.parse(line)).find((m) => m.id === want);
      if (reply) return reply.result;
      await Promise.race([once(child.stdout, "lines"), once(child, "close").then(() => { throw new Error(`server ended: ${stderr}`); })]);
    }
  };
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: clientName, version: "1" } });
  send({ method: "notifications/initialized" });
  const currentBuild = async (): Promise<{ ok: boolean; why: string }> => {
    const result = await request("tools/call", { name: "get_level_readiness", arguments: {} });
    return JSON.parse(result.content[0].text).checks.find((c: { id: string }) => c.id === "current-build");
  };
  return { child, currentBuild, stdout: () => [...lines, ...(rest ? [rest] : [])] };
}

describe("two real MCP servers from two copies on one store", () => {
  it("lists both, puts the first one on different code whoever answers, and drops each when its client goes", async () => {
    const [a, b] = [makeCopy("copy-a"), makeCopy("copy-b")];
    const one = await startMcp(a.dir, "client-one");
    const two = await startMcp(b.dir, "client-two");
    for (const { currentBuild } of [one, two]) {
      const { ok, why } = await currentBuild();
      expect(ok).toBe(false);
      expect(why).toContain(`pid ${two.child.pid}`);
      const blamed = why.split("different code")[0]!;
      for (const part of ["client-one", `pid ${one.child.pid}`, a.first]) expect(why).toContain(part);
      expect(blamed).toContain("client-one");
      expect(blamed).not.toContain("client-two");
      expect(why).not.toContain(tmp);
    }

    expect(await ending(one.child, () => one.child.stdin.end())).toEqual({ code: 0, signal: null });
    const alone = await two.currentBuild();
    expect(alone.ok).toBe(true);
    expect(alone.why).toContain("client-two");
    expect(alone.why).not.toContain("client-one");

    const moved = b.commit("moved");
    const after = await two.currentBuild();
    expect(after.ok).toBe(false);
    expect(after.why).toContain(moved);

    expect(await ending(two.child, () => two.child.stdin.end())).toEqual({ code: 0, signal: null });
    expect(rows()).toEqual([]);
    for (const line of [...one.stdout(), ...two.stdout()]) expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
  }, SLOW);
});
