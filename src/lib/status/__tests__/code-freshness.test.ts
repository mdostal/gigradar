import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../store/db.js";
import { listProcessInstances, writeProcessInstance, type ProcessInstance } from "../../store/process-runtime.js";
import {
  detectLaunchMode,
  evaluateCodeFreshness,
  formatRestartStep,
  formatStaleSourceIssueNote,
  isCurrentProcessStale,
  registerCurrentProcess,
  resetCodeFreshnessCache,
  setCurrentClientName,
  type CheckoutState,
} from "../code-freshness.js";

const START = Date.parse("2026-12-14T10:00:00.000Z");
const iso = (seconds: number) => new Date(START + seconds * 1000).toISOString();
const disk = (commit: string | null, extra: Partial<CheckoutState> = {}) =>
  () => ({ version: "0.59.0", commit, packaged: false, remoteBehind: null, ...extra });
const program = (id: string, extra: Partial<ProcessInstance> = {}): ProcessInstance => ({
  id, role: "mcp", copyId: "copy-a", version: "0.59.0", commit: "aaaa00000001", startedAt: iso(0),
  launchMode: "terminal", packaged: false, pid: 4001, clientName: null, ...extra,
});

describe("code-freshness (PANT-2530)", () => {
  let db: ReturnType<typeof getDb>;
  const seen = (entry: ProcessInstance, at = iso(0)) => writeProcessInstance(entry, at, { db });
  /** Asked at `seconds` after START, by a program of `copy-a` unless told otherwise. */
  const ask = (commit: string | null, deps: Parameters<typeof evaluateCodeFreshness>[0] = {}) =>
    evaluateCodeFreshness({ db, now: () => START + 1000, platform: "linux", copyId: "copy-a", getCheckoutState: disk(commit), ...deps });

  beforeEach(() => {
    db = getDb({ path: ":memory:" });
    resetCodeFreshnessCache();
  });

  afterEach(() => {
    resetCodeFreshnessCache();
    closeDb();
  });

  it("records the process with no path or personal data, and starts no timer", () => {
    const setInterval = vi.spyOn(globalThis, "setInterval");
    const recorded = registerCurrentProcess("scheduler", { db, now: () => START, env: {}, getCheckoutState: disk("abc123456789") });
    expect(recorded).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), role: "scheduler", copyId: expect.stringMatching(/^[0-9a-f]{12}$/),
      version: "0.59.0", commit: "abc123456789", startedAt: iso(0), launchMode: "terminal", packaged: false,
      pid: process.pid, clientName: null,
    });
    expect(listProcessInstances(iso(-1), { db })).toEqual([recorded]);
    expect(JSON.stringify(db.prepare("SELECT * FROM process_instances").all())).not.toMatch(/[\\/]|gigradar/);
    expect(setInterval).not.toHaveBeenCalled();
    setInterval.mockRestore();
    expect(db.prepare("SELECT COUNT(*) AS n FROM process_runtime").get()).toEqual({ n: 0 });
  });

  it("lists two MCP servers on different commits and names the one that started first", () => {
    seen(program("old", { clientName: "client-one", pid: 4001 }));
    seen(program("new", { copyId: "copy-b", commit: "bbbb00000002", startedAt: iso(1), pid: 4002, clientName: "client-two" }));
    for (const reader of [{ copyId: "copy-a", commit: "aaaa00000001" }, { copyId: "copy-b", commit: "bbbb00000002" }]) {
      const report = ask(reader.commit, { copyId: reader.copyId });
      expect(report.processes.map((p) => [p.clientName, p.pid, p.stale])).toEqual([["client-one", 4001, true], ["client-two", 4002, false]]);
      const [warning] = report.warnings;
      expect(warning).toMatchObject({ kind: "stale-process", role: "mcp", pid: 4001, restartStep: expect.stringContaining("MCP client") });
      for (const part of ["different code", "client-one", "4001", iso(0), "aaaa00000001", "bbbb00000002"]) expect(warning!.message).toContain(part);
      expect(JSON.stringify(report)).not.toMatch(/older/i);
    }
  });

  it("says that the answering program is on different code when another copy started later", () => {
    const self = registerCurrentProcess("mcp", { db, now: () => START, copyId: "copy-a", env: {}, getCheckoutState: disk("aaaa00000001") });
    expect(isCurrentProcessStale({ db, now: () => START + 1000, copyId: "copy-a", getCheckoutState: disk("aaaa00000001") })).toBe(false);
    seen(program("new", { role: "dashboard", copyId: "copy-b", commit: "bbbb00000002", startedAt: iso(1), pid: 4002 }));
    const report = ask("aaaa00000001");
    // The old copy blames itself. It never tells the owner to restart the new program.
    expect(report.processes.filter((p) => p.stale)).toEqual([expect.objectContaining({ self: true, pid: self.pid })]);
    expect(report.warnings.map((w) => w.restartStep).filter(Boolean)).toEqual([formatRestartStep("mcp", "terminal", "linux")]);
    expect(isCurrentProcessStale({ db, now: () => START + 1000, copyId: "copy-a", getCheckoutState: disk("aaaa00000001") })).toBe(true);
  });

  it("does not call the answering program stale because of an old client elsewhere", () => {
    seen(program("old", { commit: "0000old00000", startedAt: iso(-5), copyId: "copy-b" }));
    registerCurrentProcess("mcp", { db, now: () => START, copyId: "copy-a", env: {}, getCheckoutState: disk("aaaa00000001") });
    expect(ask("aaaa00000001").hasWarnings).toBe(true);
    expect(isCurrentProcessStale({ db, now: () => START + 1000, copyId: "copy-a", getCheckoutState: disk("aaaa00000001") })).toBe(false);
  });

  it("after a rollback, names the programs that still run the newer build", () => {
    seen(program("newer", { commit: "bbbb00000002", pid: 4002 }));
    seen(program("rolled-back", { role: "dashboard", commit: "aaaa00000001", startedAt: iso(1), pid: 4003 }));
    expect(ask("aaaa00000001").processes.map((p) => [p.pid, p.stale])).toEqual([[4002, true], [4003, false]]);
  });

  it("warns when a program's own copy moved after it started, but judges other copies by the first rule only", () => {
    seen(program("only", { role: "scheduler", launchMode: "service" }));
    const moved = ask("cccc00000003");
    expect(moved.warnings).toEqual([expect.objectContaining({ kind: "stale-process", restartStep: expect.stringContaining("systemctl restart gigradar-scheduler") })]);
    expect(moved.warnings[0]!.message).toMatch(/aaaa00000001.*different code.*cccc00000003|different code.*aaaa00000001.*cccc00000003/);
    expect(ask("cccc00000003", { copyId: "copy-b" }).hasWarnings).toBe(false);
  });

  it("still sees the move when a second copy of the module loads later in the same process", async () => {
    registerCurrentProcess("dashboard", { db, now: () => START, copyId: "copy-a", env: {}, getCheckoutState: disk("aaaa00000001") });
    vi.resetModules();
    const second = await import("../code-freshness.js");
    const deps = { db, now: () => START + 1000, copyId: "copy-a", env: {}, getCheckoutState: disk("cccc00000003") };
    expect(second.registerCurrentProcess("dashboard", deps).commit).toBe("aaaa00000001");
    expect(second.evaluateCodeFreshness(deps).processes).toEqual([expect.objectContaining({ self: true, stale: true, commit: "aaaa00000001" })]);
    expect(second.isCurrentProcessStale(deps)).toBe(true);
    second.resetCodeFreshnessCache();
    expect(formatStaleSourceIssueNote("dashboard", deps)).toBeNull();
  });

  it("does not list a program two minutes after its last sign of life, and lists it again when it beats", () => {
    const entry = program("sleeper");
    seen(entry);
    const at = (seconds: number) => ask("aaaa00000001", { now: () => START + seconds * 1000 }).processes.length;
    expect([at(119), at(120), at(600)]).toEqual([1, 0, 0]);
    seen(entry, iso(601));
    expect(at(602)).toBe(1);
  });

  it("reads nothing from the old one-row table and does not write it", () => {
    db.prepare("INSERT INTO process_runtime VALUES ('mcp', '0.1.0', 'old', ?, 'terminal', 0, ?)").run(iso(0), iso(0));
    expect(ask("aaaa00000001")).toMatchObject({ processes: [], hasWarnings: false, signsOfLife: 0 });
  });

  it("names every program that disagrees, also two of one role", () => {
    seen(program("one", { pid: 4001 }));
    seen(program("two", { pid: 4002 }));
    seen(program("three", { pid: 4003, startedAt: iso(1), commit: "bbbb00000002" }));
    const mismatch = ask("bbbb00000002", { copyId: "copy-b" }).warnings.find((w) => w.kind === "version-mismatch");
    for (const pid of ["4001", "4002", "4003"]) expect(mismatch?.message).toContain(pid);
  });

  it("reports how far the checkout is behind remote when reachable, and skips without error when offline", () => {
    seen(program("dash", { role: "dashboard", commit: "samecommit123" }));
    const online = ask(null, { getCheckoutState: disk("samecommit123", { remoteBehind: 4 }) });
    expect(online.warnings).toEqual([{ kind: "checkout-behind", message: expect.stringContaining("4 commits behind") }]);
    expect(ask("samecommit123").warnings).toEqual([]);
  });

  it("uses app version for packaged builds where git is not available", () => {
    seen(program("app", { role: "dashboard", version: "0.58.0", commit: null, packaged: true, launchMode: "desktop" }));
    const packaged = (version: string) => ask(null, { getCheckoutState: disk(null, { version, packaged: true }) });
    expect(packaged("0.59.0").warnings).toEqual([expect.objectContaining({ kind: "stale-process", restartStep: expect.stringContaining("desktop app") })]);
    expect(packaged("0.58.0").hasWarnings).toBe(false);
  });

  it("cleans a client's name and cuts it to 60 characters", () => {
    const self = registerCurrentProcess("mcp", { db, now: () => START, env: {}, getCheckoutState: disk("aaaa00000001") });
    const named = (name: string | undefined) => (setCurrentClientName(name), ask("aaaa00000001").processes.find((p) => p.pid === self.pid)?.clientName);
    expect(named("claude-code")).toBe("claude-code");
    expect(named("  a\u0000b\n\tc\u202e  d ")).toBe("a b c d");
    expect(named("x".repeat(200))).toBe("x".repeat(60));
    expect(named("/home/someone/bin/client")).toBe("client");
    expect(named("C:\\Users\\someone\\client")).toBe("client");
    expect(named("@scope/client")).toBe("@scope/client");
    expect(named(" \n ")).toBeNull();
    expect(named(undefined)).toBeNull();
  });

  it("detects launch mode and formats restart steps for service, desktop, and terminal", () => {
    expect(detectLaunchMode({ INVOCATION_ID: "systemd-unit" })).toBe("service");
    expect(detectLaunchMode({ GIGRADAR_TAURI: "1" })).toBe("desktop");
    expect(detectLaunchMode({})).toBe("terminal");

    expect(formatRestartStep("scheduler", "service", "linux")).toContain("systemctl restart gigradar-scheduler");
    expect(formatRestartStep("scheduler", "service", "darwin")).toContain("launchctl kickstart");
    expect(formatRestartStep("dashboard", "desktop", "darwin")).toContain("desktop app");
    expect(formatRestartStep("scheduler", "terminal", "linux")).toContain("npm run scheduler");
    expect(formatRestartStep("dashboard", "terminal", "linux")).toContain("npm run build && npm run start");
    expect(formatRestartStep("mcp", "terminal", "linux")).toContain("MCP client");
  });

  it("produces a 'Restart before debugging' note when a source fails while loaded code is stale", () => {
    const fakeNow = () => Date.parse("2026-12-13T12:00:00.000Z");
    registerCurrentProcess("scheduler", {
      db,
      now: fakeNow,
      env: {},
      getCheckoutState: () => ({
        version: "0.59.0",
        commit: "oldsha000001",
        packaged: false,
        remoteBehind: null,
      }),
    });

    // Same commit -> no stale note
    const freshNote = formatStaleSourceIssueNote("scheduler", {
      db,
      getCheckoutState: () => ({
        version: "0.59.0",
        commit: "oldsha000001",
        packaged: false,
        remoteBehind: null,
      }),
    });
    expect(freshNote).toBeNull();

    // Newer commit on disk -> stale note with "Restart before debugging"
    const staleNote = formatStaleSourceIssueNote("scheduler", {
      db,
      getCheckoutState: () => ({
        version: "0.59.0",
        commit: "newsha000002",
        packaged: false,
        remoteBehind: null,
      }),
    });
    expect(staleNote).not.toBeNull();
    expect(staleNote?.messageSuffix).toContain("Restart before debugging");
    expect(staleNote?.messageSuffix).toContain("oldsha000001");
    expect(staleNote?.messageSuffix).toContain("newsha000002");
    expect(staleNote?.context.staleCode).toBe(true);
    expect(staleNote?.context.restartStep).toContain("npm run scheduler");
  });
});
