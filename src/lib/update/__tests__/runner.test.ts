import { describe, expect, it } from "vitest";
import type { BusyWork } from "../busy.js";
import type { FetchedRelease, ReleaseManifest, UpdatePlan } from "../manifest.js";
import { runRestore, runUpdate, type UpdateHost } from "../runner.js";
import type { SnapshotListing } from "../snapshot.js";

function release(version: string, overrides: Partial<ReleaseManifest> = {}): FetchedRelease {
  return {
    version,
    verified: true,
    manifest: {
      version,
      kind: "compatible",
      notes: `Fixes in ${version}.`,
      minFromVersion: "0.1.0",
      dataReversible: true,
      schemaVersion: 2,
      checks: { test: true, typecheck: true, evalApply: true },
      ...overrides,
    },
  };
}

/** A pretend install: the code folder, the data, what runs, and every step in order. */
class FakeHost implements UpdateHost {
  log: string[] = [];
  codeDir = "/install/releases/0.1.0";
  data = "data-before";
  guarded = "policy-hash";
  running = true;
  busy: BusyWork[][] = [];
  healthyVersions = new Set(["0.1.0", "0.2.0", "0.3.0", "0.4.0"]);
  clock = Date.parse("2026-12-01T10:00:00Z");
  /** What the new code does to the data when it starts. */
  migrate = (data: string) => `${data}+migrated`;

  constructor(public releases: FetchedRelease[]) {}

  private version(): string {
    return this.codeDir.split("/").at(-1) ?? "";
  }
  currentVersion() {
    return this.version();
  }
  async fetchReleases() {
    return this.releases;
  }
  async prepare(version: string) {
    this.log.push(`prepare ${version}`);
    return { version, dir: `/install/releases/${version}` };
  }
  findBusyWork() {
    return this.busy.shift() ?? [];
  }
  saved: string | null = null;
  async snapshot(plan: UpdatePlan): Promise<SnapshotListing> {
    this.log.push(`snapshot ${plan.current}->${plan.target}`);
    this.saved = this.data;
    return { id: "snap-1" } as SnapshotListing;
  }
  async restore(snapshot: SnapshotListing) {
    this.log.push(`restore ${snapshot.id}`);
    if (this.saved === null) throw new Error("no snapshot");
    this.data = this.saved;
  }
  guardedSettings() {
    return this.guarded;
  }
  async holdAndStop(opts: { endSessions?: boolean } = {}) {
    this.log.push(opts.endSessions ? "stop+sessions" : "stop");
    this.running = false;
  }
  async switchTo(dir: string) {
    this.log.push(`switch ${dir.split("/").at(-1)}`);
    const before = this.codeDir;
    this.codeDir = dir;
    return before;
  }
  async release() {
    this.log.push("start");
    this.running = true;
    if (this.version() !== "0.1.0") this.data = this.migrate(this.data);
  }
  async healthCheck() {
    return this.healthyVersions.has(this.version()) ? [] : [`${this.version()} does not answer on /api/health`];
  }
  stale = 0;
  staleSessions() {
    return this.stale;
  }
  async sleep(ms: number) {
    this.clock += ms;
  }
  now() {
    return new Date(this.clock);
  }
}

describe("runUpdate", () => {
  it("an easy update restarts in place after a snapshot and reports open agent sessions", async () => {
    const host = new FakeHost([release("0.2.0"), release("0.3.0")]);
    host.stale = 2;
    const result = await runUpdate(host);
    expect(result).toMatchObject({ status: "updated", from: "0.1.0", to: "0.3.0", snapshotId: "snap-1", staleSessions: 2 });
    expect(result.message).toContain("Restart the 2 open agent sessions");
    expect(host.log).toEqual(["prepare 0.3.0", "snapshot 0.1.0->0.3.0", "stop", "switch 0.3.0", "start"]);
    expect(host.data).toBe("data-before+migrated");
  });

  it("a breaking update warns first and changes nothing until confirmed", async () => {
    const host = new FakeHost([release("0.2.0", { kind: "breaking", notes: "Renames the digest setting.", dataReversible: false })]);
    const asked = await runUpdate(host);
    expect(asked.status).toBe("needs-confirmation");
    expect(asked.plan?.reasons).toEqual(["0.2.0 is a breaking release: Renames the digest setting."]);
    expect(host.log).toEqual([]);

    host.stale = 1;
    const confirmed = await runUpdate(host, { confirmBreaking: true });
    expect(confirmed).toMatchObject({ status: "updated", to: "0.2.0", staleSessions: 0 });
    expect(host.log).toContain("snapshot 0.1.0->0.2.0");
    // Open agent sessions end with the dashboard and scheduler: no old code on the changed data.
    expect(host.log).toContain("stop+sessions");
    expect(confirmed.message).toContain("Open agent sessions were ended");
  });

  it("a skipped breaking version makes the whole update ask first", async () => {
    const host = new FakeHost([release("0.2.0"), release("0.3.0", { kind: "breaking", notes: "Drops a tool." }), release("0.4.0")]);
    const result = await runUpdate(host);
    expect(result).toMatchObject({ status: "needs-confirmation", to: "0.4.0" });
    expect(result.plan?.reasons).toEqual(["0.3.0 is a breaking release: Drops a tool."]);
    expect(host.currentVersion()).toBe("0.1.0");
  });

  it("a failed update switches back and restores the data from before", async () => {
    const host = new FakeHost([release("0.2.0")]);
    host.healthyVersions.delete("0.2.0");
    const result = await runUpdate(host);
    expect(result).toMatchObject({ status: "rolled-back", from: "0.1.0", to: "0.2.0", snapshotId: "snap-1" });
    expect(result.problems).toEqual(["0.2.0 does not answer on /api/health"]);
    expect(host.currentVersion()).toBe("0.1.0");
    expect(host.data).toBe("data-before");
    expect(host.running).toBe(true);
    expect(host.log).toEqual(["prepare 0.2.0", "snapshot 0.1.0->0.2.0", "stop", "switch 0.2.0", "start", "stop", "switch 0.1.0", "restore snap-1", "start"]);
  });

  it("rolls back when the schedule or submit policy changed across the restart", async () => {
    const host = new FakeHost([release("0.2.0")]);
    host.migrate = (data) => {
      host.guarded = "another-hash";
      return data;
    };
    const result = await runUpdate(host);
    expect(result.status).toBe("rolled-back");
    expect(result.problems).toEqual(["the schedule or submit policy changed"]);
  });

  it("says so when the restore fails too, and names the snapshot", async () => {
    const host = new FakeHost([release("0.2.0")]);
    host.healthyVersions.clear();
    const result = await runUpdate(host);
    expect(result.status).toBe("rollback-failed");
    expect(result.message).toContain("snap-1");
    expect(host.log.at(-1)).toBe("start");
  });

  it("keeps credentials in a failed clone's URL out of the result", async () => {
    const host = new FakeHost([release("0.2.0")]);
    host.prepare = async () => {
      throw new Error("Command failed: git clone --branch v0.2.0 https://someone:example-token@example.invalid/gigradar.git /install/releases/0.2.0");
    };
    const result = await runUpdate(host);
    expect(result.status).toBe("failed");
    expect(result.message).not.toContain("example-token");
    expect(result.message).toContain("https://***@example.invalid/gigradar.git");
  });

  it("lifts the hold and changes nothing when the programs do not stop", async () => {
    const host = new FakeHost([release("0.2.0")]);
    host.holdAndStop = async () => {
      host.log.push("stop");
      throw new Error("the dashboard or scheduler did not stop within a minute");
    };
    const result = await runUpdate(host);
    expect(result.status).toBe("failed");
    expect(result.message).toContain("nothing was changed");
    expect(host.log).toEqual(["prepare 0.2.0", "snapshot 0.1.0->0.2.0", "stop", "start"]);
    expect(host.currentVersion()).toBe("0.1.0");
    expect(host.data).toBe("data-before");
  });

  it("takes the snapshot again when work started while it was taken", async () => {
    const host = new FakeHost([release("0.2.0")]);
    const scan: BusyWork = { kind: "scan", since: "2026-12-01T10:00:00Z", label: "a scan is running" };
    host.busy = [[], [scan], [], []];
    const result = await runUpdate(host, { pollMs: 1000 });
    expect(result.status).toBe("updated");
    expect(host.log.filter((step) => step.startsWith("snapshot"))).toHaveLength(2);
  });

  it("gives up without a restart when work keeps starting during the snapshot", async () => {
    const host = new FakeHost([release("0.2.0")]);
    const scan: BusyWork = { kind: "scan", since: "2026-12-01T10:00:00Z", label: "a scan is running" };
    host.busy = [[], [scan], [], [scan], [], [scan]];
    const result = await runUpdate(host, { pollMs: 1000 });
    expect(result.status).toBe("busy");
    expect(host.log).not.toContain("stop");
  });

  it("waits for running work, then goes on", async () => {
    const host = new FakeHost([release("0.2.0")]);
    host.busy = [[{ kind: "scan", since: "2026-12-01T09:58:00Z", label: "a scan is running" }]];
    const result = await runUpdate(host, { pollMs: 1000 });
    expect(result.status).toBe("updated");
  });

  it("asks instead of restarting when the work does not finish in time", async () => {
    const host = new FakeHost([release("0.2.0")]);
    const interview: BusyWork = { kind: "interview", since: "2026-12-01T09:50:00Z", label: "an interview is being recorded" };
    host.busy = Array.from({ length: 100 }, () => [interview]);
    const result = await runUpdate(host, { waitForIdleMs: 5000, pollMs: 1000 });
    expect(result).toMatchObject({ status: "busy", busy: [interview] });
    expect(result.message).toContain("an interview is being recorded");
    expect(host.log).toEqual(["prepare 0.2.0"]);
    expect(host.data).toBe("data-before");
  });

  it("does not restart when the snapshot fails its check", async () => {
    const host = new FakeHost([release("0.2.0")]);
    host.snapshot = async () => {
      throw new Error("integrity_check: page 3 is damaged");
    };
    const result = await runUpdate(host);
    expect(result.status).toBe("failed");
    expect(host.log).toEqual(["prepare 0.2.0"]);
  });

  it("reports up to date when nothing newer passed its checks", async () => {
    const host = new FakeHost([release("0.2.0", { checks: { test: true, typecheck: true, evalApply: false } })]);
    expect((await runUpdate(host)).status).toBe("up-to-date");
  });
});

describe("runRestore", () => {
  const snapshot = { id: "snap-1", fromVersion: "0.1.0", createdAt: "2026-12-01T09:00:00Z" } as SnapshotListing;

  it("after an update, puts back the code and the data from before", async () => {
    const host = new FakeHost([release("0.2.0")]);
    const updated = await runUpdate(host);
    expect(updated.previousDir).toBe("/install/releases/0.1.0");
    host.data = "data-written-by-0.2.0";
    host.log.length = 0;

    const restored = await runRestore(host, snapshot, { codeDir: updated.previousDir });
    expect(restored.status).toBe("restored");
    expect(host.currentVersion()).toBe("0.1.0");
    expect(host.data).toBe("data-before");
    expect(host.log).toEqual(["stop", "switch 0.1.0", "restore snap-1", "start"]);
  });

  it("changes nothing when the code the snapshot was taken under is gone", async () => {
    const host = new FakeHost([]);
    host.codeDir = "/install/releases/0.2.0";
    const result = await runRestore(host, snapshot);
    expect(result.status).toBe("restore-failed");
    expect(host.log).toEqual([]);
  });

  it("switches the code back when the data could not be put back", async () => {
    const host = new FakeHost([]);
    host.codeDir = "/install/releases/0.2.0";
    host.restore = async () => {
      throw new Error("snapshot snap-1 fails its check");
    };
    const result = await runRestore(host, snapshot, { codeDir: "/install/releases/0.1.0" });
    expect(result.status).toBe("restore-failed");
    expect(host.currentVersion()).toBe("0.2.0");
    expect(host.log).toEqual(["stop", "switch 0.1.0", "switch 0.2.0", "start"]);
  });

  it("keeps the snapshot's code when the store was already put back", async () => {
    const host = new FakeHost([]);
    host.codeDir = "/install/releases/0.2.0";
    host.restore = async () => {
      const error = new Error("snapshot snap-1 was only partly put back (ENOSPC); restore it again");
      error.name = "PartialRestoreError";
      throw error;
    };
    const result = await runRestore(host, snapshot, { codeDir: "/install/releases/0.1.0" });
    expect(result.status).toBe("restore-failed");
    expect(result.message).toContain("restore it again");
    expect(host.currentVersion()).toBe("0.1.0");
    expect(host.log).toEqual(["stop", "switch 0.1.0", "start"]);
  });

  it("waits for running work like an update", async () => {
    const host = new FakeHost([]);
    host.busy = Array.from({ length: 10 }, () => [{ kind: "mail-sweep" as const, since: "2026-12-01T09:59:00Z", label: "the mail sweep is running" }]);
    const result = await runRestore(host, snapshot, { waitForIdleMs: 2000, pollMs: 1000 });
    expect(result.status).toBe("busy");
    expect(host.log).toEqual([]);
  });
});
