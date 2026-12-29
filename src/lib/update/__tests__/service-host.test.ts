import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openIsolatedDb } from "../../store/db.js";
import { writeProcessInstance, type ProcessInstance } from "../../store/process-runtime.js";
import { profileDataDir } from "../../store/path.js";
import { DEFAULT_PROFILE_ID, setProcessProfile } from "../../store/profile-context.js";
import { createServiceHost, isReadyCodeDir, serviceLayout, type Exec, type ServiceLayout } from "../service-host.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date("2026-12-01T10:00:00Z");

/** A service root with invented data: a checkout at 0.1.0 behind the `current` link. */
function serviceRoot(): ServiceLayout {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-service-")));
  dirs.push(root);
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ version: "0.1.0" }));
  fs.symlinkSync(checkout, path.join(root, "current"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir);
  const dbPath = path.join(dataDir, "gigs.db");
  openIsolatedDb(dbPath).close();
  return {
    root,
    current: path.join(root, "current"),
    releases: path.join(root, "releases"),
    holdFile: path.join(root, "update.hold"),
    location: { dataDir, dbPath },
    dashboardPort: 3917,
    feedUrl: "https://example.invalid/release-feed.json",
  };
}

function program(layout: ServiceLayout, id: string, role: ProcessInstance["role"], pid: number, launchMode: ProcessInstance["launchMode"] = "service", startedAt = "2026-12-01T09:00:00Z") {
  const db = openIsolatedDb(layout.location.dbPath);
  writeProcessInstance(
    { id, role, copyId: "abc123", version: "0.1.0", commit: null, startedAt, launchMode, packaged: false, pid, clientName: role === "mcp" ? "example-client" : null },
    NOW.toISOString(),
    { db },
  );
  db.close();
}

/** Pretends to run git and npm: a clone makes the folder, a build leaves a marker. */
function fakeExec(calls: string[]): Exec {
  return async (file, args, opts) => {
    calls.push(`${file} ${args[0]}`);
    if (file === "git" && args[0] === "remote") return "https://example.invalid/gigradar.git\n";
    if (file === "git" && args[0] === "clone") {
      const dest = args.at(-1)!;
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ version: args[args.indexOf("--branch") + 1]!.slice(1) }));
    }
    if (file === "npm" && args[1] === "build") fs.writeFileSync(path.join(opts.cwd, "built"), "");
    return "";
  };
}

describe("service host", () => {
  it("builds a version beside the running copy and reuses a finished build", async () => {
    const layout = serviceRoot();
    const calls: string[] = [];
    const host = createServiceHost(layout, { exec: fakeExec(calls), now: () => NOW });
    const prepared = await host.prepare("0.2.0");
    expect(prepared.dir).toBe(path.join(layout.releases, "0.2.0"));
    expect(calls).toEqual(["git remote", "git clone", "npm ci", "npm run"]);
    expect(host.currentVersion()).toBe("0.1.0");

    calls.length = 0;
    await host.prepare("0.2.0");
    expect(calls).toEqual([]);
  });

  it("clones from the upstream, never from the running copy", async () => {
    const layout = { ...serviceRoot(), releaseRepo: "https://example.invalid/upstream.git" };
    const cloned: string[][] = [];
    const exec = fakeExec([]);
    const host = createServiceHost(layout, {
      exec: async (file, args, opts) => {
        if (file === "git") cloned.push(args);
        return exec(file, args, opts);
      },
      now: () => NOW,
    });
    await host.prepare("0.2.0");
    expect(cloned).toHaveLength(1);
    expect(cloned[0]).toContain("https://example.invalid/upstream.git");
    expect(cloned[0]).toContain("v0.2.0");
  });

  it("knows a built copy of a version from an unbuilt or other one", () => {
    const layout = serviceRoot();
    const checkout = path.join(layout.root, "checkout");
    expect(isReadyCodeDir(checkout, "0.1.0")).toBe(false);
    fs.mkdirSync(path.join(checkout, ".next"));
    fs.writeFileSync(path.join(checkout, ".next", "BUILD_ID"), "build-1");
    expect(isReadyCodeDir(checkout, "0.1.0")).toBe(true);
    expect(isReadyCodeDir(checkout, "0.2.0")).toBe(false);
    expect(isReadyCodeDir(path.join(layout.root, "missing"), "0.1.0")).toBe(false);
  });

  it("refuses a version that is not a plain version before it removes or clones anything", async () => {
    const layout = serviceRoot();
    const data = path.join(layout.root, "data");
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, "keep.txt"), "fixture");
    const calls: string[] = [];
    const host = createServiceHost(layout, { exec: fakeExec(calls), now: () => NOW });
    for (const version of ["0.2.0/../../data", "../data", "0.2.0/x", ""]) {
      await expect(host.prepare(version), version).rejects.toThrow(/not a release version/);
    }
    expect(fs.readFileSync(path.join(data, "keep.txt"), "utf8")).toBe("fixture");
    expect(calls).toEqual([]);
  });

  it("refuses to build when `current` is a folder, so nothing gets switched", async () => {
    const layout = serviceRoot();
    const real = fs.realpathSync(layout.current);
    fs.rmSync(layout.current);
    fs.renameSync(real, layout.current);
    const host = createServiceHost(layout, { exec: fakeExec([]), now: () => NOW });
    await expect(host.prepare("0.2.0")).rejects.toThrow(/is a folder, not a link/);
  });

  it("holds, stops only the service dashboard and scheduler, switches the link and releases", async () => {
    const layout = serviceRoot();
    program(layout, "d", "dashboard", 101);
    program(layout, "s", "scheduler", 102);
    program(layout, "m", "mcp", 103);
    program(layout, "t", "dashboard", 104, "terminal");
    const alive = new Set([101, 102, 103, 104]);
    const signalled: number[] = [];
    const host = createServiceHost(layout, {
      now: () => NOW,
      alive: (pid) => alive.has(pid),
      signal: (pid) => {
        signalled.push(pid);
        alive.delete(pid);
      },
    });

    await host.holdAndStop();
    expect(fs.existsSync(layout.holdFile)).toBe(true);
    expect(signalled.sort()).toEqual([101, 102]);

    const release = path.join(layout.releases, "0.2.0");
    fs.mkdirSync(release, { recursive: true });
    fs.writeFileSync(path.join(release, "package.json"), JSON.stringify({ version: "0.2.0" }));
    const previous = await host.switchTo(release);
    expect(previous).toBe(path.join(layout.root, "checkout"));
    expect(fs.lstatSync(layout.current).isSymbolicLink()).toBe(true);
    expect(host.currentVersion()).toBe("0.2.0");
    expect(host.staleSessions()).toBe(1);

    await host.release();
    expect(fs.existsSync(layout.holdFile)).toBe(false);
  });

  it("gives up when a program does not stop", async () => {
    const layout = serviceRoot();
    program(layout, "d", "dashboard", 101);
    let clock = NOW.getTime();
    const host = createServiceHost(layout, {
      now: () => new Date(clock),
      alive: () => true,
      signal: () => undefined,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    await expect(host.holdAndStop()).rejects.toThrow(/did not stop/);
  });

  it("counts the scheduler as back only once it signs in after the stop", async () => {
    const layout = serviceRoot();
    program(layout, "s", "scheduler", 102);
    let clock = NOW.getTime();
    const alive = new Set([102]);
    const deps = {
      now: () => new Date(clock),
      alive: (pid: number) => alive.has(pid),
      signal: (pid: number) => void alive.delete(pid),
      sleep: async (ms: number) => {
        clock += ms;
      },
      fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      listTools: async () => ["list_gigs"],
    };
    const quiet = createServiceHost(layout, deps);
    await quiet.holdAndStop();
    await quiet.release();
    expect(await quiet.healthCheck()).toContain("the scheduler did not start again");

    alive.add(102);
    const back = createServiceHost(layout, deps);
    await back.holdAndStop();
    program(layout, "s2", "scheduler", 202, "service", new Date(clock + 1000).toISOString());
    await back.release();
    expect(await back.healthCheck()).not.toContain("the scheduler did not start again");
  });

  it("ends open agent sessions too when asked, as for a breaking update", async () => {
    const layout = serviceRoot();
    program(layout, "d", "dashboard", 101);
    program(layout, "m", "mcp", 103);
    const alive = new Set([101, 103]);
    const signalled: number[] = [];
    const host = createServiceHost(layout, {
      now: () => NOW,
      alive: (pid) => alive.has(pid),
      signal: (pid) => {
        signalled.push(pid);
        alive.delete(pid);
      },
    });
    await host.holdAndStop({ endSessions: true });
    expect(signalled.sort()).toEqual([101, 103]);
  });

  it("ends open agent sessions before it puts a snapshot back", async () => {
    const layout = serviceRoot();
    const host = createServiceHost(layout, { now: () => NOW });
    const plan = { current: "0.1.0", target: "0.2.0", kind: "compatible" as const, steps: [], dataReversible: true, reasons: [], schemaVersion: 2 };
    const snapshot = await host.snapshot(plan);
    program(layout, "m", "mcp", 103);
    const alive = new Set([103]);
    const signalled: number[] = [];
    const restoring = createServiceHost(layout, {
      now: () => NOW,
      alive: (pid) => alive.has(pid),
      signal: (pid) => {
        signalled.push(pid);
        alive.delete(pid);
      },
    });
    await restoring.restore(snapshot);
    expect(signalled).toEqual([103]);
  });

  it("snapshots and restores the store", async () => {
    const layout = serviceRoot();
    const db = openIsolatedDb(layout.location.dbPath);
    db.exec("CREATE TABLE fixture_rows (title TEXT)");
    db.prepare("INSERT INTO fixture_rows VALUES (?)").run("Interim CFO, Example Ltd");
    db.close();
    const host = createServiceHost(layout, { now: () => NOW });
    const plan = { current: "0.1.0", target: "0.2.0", kind: "compatible" as const, steps: [], dataReversible: true, reasons: [], schemaVersion: 2 };
    const snapshot = await host.snapshot(plan);

    const after = openIsolatedDb(layout.location.dbPath);
    after.exec("DELETE FROM fixture_rows");
    after.close();
    await host.restore(snapshot);

    const check = openIsolatedDb(layout.location.dbPath);
    expect(check.prepare("SELECT title FROM fixture_rows").all()).toEqual([{ title: "Interim CFO, Example Ltd" }]);
    check.close();
  });
});

describe("service layout", () => {
  it("keeps the update's state and snapshots in the owner's data directory whichever profile is picked", () => {
    setProcessProfile("kim-fixture");
    try {
      expect(serviceLayout({}).location.dataDir).toBe(profileDataDir(DEFAULT_PROFILE_ID));
    } finally {
      setProcessProfile(DEFAULT_PROFILE_ID);
    }
  });
});
