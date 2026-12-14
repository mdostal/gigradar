import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../../store/db.js";
import { listProcessRuntimes, recordProcessRuntime } from "../../store/process-runtime.js";
import {
  detectLaunchMode,
  evaluateCodeFreshness,
  formatRestartStep,
  formatStaleSourceIssueNote,
  registerCurrentProcess,
  resetCodeFreshnessCache,
  type CheckoutState,
} from "../code-freshness.js";

describe("code-freshness (PANT-2530)", () => {
  let db: ReturnType<typeof getDb>;

  beforeEach(() => {
    db = getDb({ path: ":memory:" });
    resetCodeFreshnessCache();
  });

  afterEach(() => {
    resetCodeFreshnessCache();
    closeDb();
  });

  it("records version, commit, start time, role, and launch mode with no paths or personal data", () => {
    const fakeNow = () => Date.parse("2026-12-14T10:00:00.000Z");
    const checkout: CheckoutState = {
      version: "0.59.0",
      commit: "abc123456789",
      packaged: false,
      remoteBehind: null,
    };

    const recorded = registerCurrentProcess("scheduler", {
      db,
      now: fakeNow,
      env: {},
      getCheckoutState: () => checkout,
    });

    expect(recorded).toEqual({
      role: "scheduler",
      version: "0.59.0",
      commit: "abc123456789",
      startedAt: "2026-12-14T10:00:00.000Z",
      launchMode: "terminal",
      packaged: false,
      updatedAt: "2026-12-14T10:00:00.000Z",
    });

    const rows = listProcessRuntimes({ db });
    expect(rows).toHaveLength(1);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("/home/");
    expect(serialized).not.toContain("/Users/");
    expect(serialized).not.toContain("C:\\");
  });

  it("warns when a running process is on an older commit than the checkout, with launch-mode restart step", () => {
    recordProcessRuntime(
      {
        role: "scheduler",
        version: "0.59.0",
        commit: "oldcommit0001",
        startedAt: "2026-12-13T08:00:00.000Z",
        launchMode: "service",
        packaged: false,
      },
      { db },
    );

    const report = evaluateCodeFreshness({
      db,
      platform: "linux",
      getCheckoutState: () => ({
        version: "0.59.0",
        commit: "newcommit0002",
        packaged: false,
        remoteBehind: 0,
      }),
    });

    expect(report.hasWarnings).toBe(true);
    expect(report.processes[0]?.stale).toBe(true);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]?.kind).toBe("stale-process");
    expect(report.warnings[0]?.role).toBe("scheduler");
    expect(report.warnings[0]?.message).toContain("oldcommit0001");
    expect(report.warnings[0]?.message).toContain("newcommit0002");
    expect(report.warnings[0]?.restartStep).toContain("systemctl restart gigradar-scheduler");
  });

  it("warns when running processes disagree on version or commit", () => {
    recordProcessRuntime(
      {
        role: "scheduler",
        version: "0.59.0",
        commit: "commit111111",
        startedAt: "2026-12-14T08:00:00.000Z",
        launchMode: "terminal",
        packaged: false,
      },
      { db },
    );
    recordProcessRuntime(
      {
        role: "mcp",
        version: "0.59.0",
        commit: "commit222222",
        startedAt: "2026-12-14T09:00:00.000Z",
        launchMode: "terminal",
        packaged: false,
      },
      { db },
    );

    const report = evaluateCodeFreshness({
      db,
      getCheckoutState: () => ({
        version: "0.59.0",
        commit: "commit222222",
        packaged: false,
        remoteBehind: null,
      }),
    });

    expect(report.hasWarnings).toBe(true);
    expect(report.warnings.some((w) => w.kind === "stale-process" && w.role === "scheduler")).toBe(true);
    expect(report.warnings.some((w) => w.kind === "version-mismatch")).toBe(true);
  });

  it("reports how far the checkout is behind remote when reachable, and skips without error when offline", () => {
    recordProcessRuntime(
      {
        role: "dashboard",
        version: "0.59.0",
        commit: "samecommit123",
        startedAt: "2026-12-14T09:00:00.000Z",
        launchMode: "terminal",
        packaged: false,
      },
      { db },
    );

    const online = evaluateCodeFreshness({
      db,
      getCheckoutState: () => ({
        version: "0.59.0",
        commit: "samecommit123",
        packaged: false,
        remoteBehind: 4,
      }),
    });

    expect(online.hasWarnings).toBe(true);
    expect(online.warnings).toHaveLength(1);
    expect(online.warnings[0]?.kind).toBe("checkout-behind");
    expect(online.warnings[0]?.message).toContain("4 commits behind");

    const offline = evaluateCodeFreshness({
      db,
      getCheckoutState: () => ({
        version: "0.59.0",
        commit: "samecommit123",
        packaged: false,
        remoteBehind: null,
      }),
    });

    expect(offline.hasWarnings).toBe(false);
    expect(offline.warnings).toHaveLength(0);
  });

  it("uses app version for packaged builds where git commit is null", () => {
    recordProcessRuntime(
      {
        role: "dashboard",
        version: "0.58.0",
        commit: null,
        startedAt: "2026-12-14T08:00:00.000Z",
        launchMode: "desktop",
        packaged: true,
      },
      { db },
    );

    const stale = evaluateCodeFreshness({
      db,
      getCheckoutState: () => ({
        version: "0.59.0",
        commit: null,
        packaged: true,
        remoteBehind: null,
      }),
    });

    expect(stale.hasWarnings).toBe(true);
    expect(stale.warnings[0]?.message).toContain("v0.58.0");
    expect(stale.warnings[0]?.message).toContain("v0.59.0");
    expect(stale.warnings[0]?.restartStep).toContain("desktop app");

    const fresh = evaluateCodeFreshness({
      db,
      getCheckoutState: () => ({
        version: "0.58.0",
        commit: null,
        packaged: true,
        remoteBehind: null,
      }),
    });

    expect(fresh.hasWarnings).toBe(false);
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
