import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { openIsolatedDb } from "../../store/db.js";
import type { BusyWork } from "../busy.js";
import {
  DESKTOP_FAILED_FILE,
  DESKTOP_PENDING_FILE,
  finishDesktopUpdate,
  planDesktopUpdate,
  prepareDesktopUpdate,
  recordDesktopResult,
  restoreDesktopSnapshot,
  type DesktopDeps,
} from "../desktop.js";
import type { FetchedRelease, ReleaseManifest } from "../manifest.js";
import { breakingSummary } from "../plan-text.js";
import { listSnapshots } from "../snapshot.js";
import { readUpdateState } from "../state.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const dirs: string[] = [];
const NOW = new Date("2026-12-20T10:00:00.000Z");

function release(version: string, overrides: Partial<ReleaseManifest> = {}, verified = true): FetchedRelease {
  return {
    version,
    verified,
    manifest: {
      version,
      kind: "compatible",
      notes: `Fixes in ${version}.`,
      minFromVersion: "0.1.0",
      dataReversible: true,
      schemaVersion: 0,
      checks: { test: true, typecheck: true, evalApply: true },
      ...overrides,
    },
  };
}

/** A desktop install with invented data: a store with one row and a config. */
function install() {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-desktop-")));
  dirs.push(dataDir);
  const dbPath = path.join(dataDir, "gigs.db");
  const db = openIsolatedDb(dbPath);
  db.exec("CREATE TABLE fixture_rows (id INTEGER PRIMARY KEY, title TEXT)");
  db.prepare("INSERT INTO fixture_rows (title) VALUES (?)").run("Fractional CTO, Example Co");
  db.close();
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ schedule: "0 7 * * *" }));
  return { dataDir, dbPath };
}

const titles = (dbPath: string) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare("SELECT title FROM fixture_rows ORDER BY id").all() as Array<{ title: string }>).map((row) => row.title);
  } finally {
    db.close();
  }
};

function deps(
  location: { dataDir: string; dbPath: string },
  overrides: Partial<DesktopDeps> & { feed?: FetchedRelease[]; busy?: BusyWork[]; problems?: string[] } = {},
): DesktopDeps & { checkedSchemas: number[] } {
  const checkedSchemas: number[] = [];
  return {
    location,
    current: "0.59.0",
    releases: async () => overrides.feed ?? [],
    findBusyWork: () => overrides.busy ?? [],
    guardedSettings: () => "fingerprint",
    healthCheck: async (schema) => {
      checkedSchemas.push(schema);
      return overrides.problems ?? [];
    },
    now: () => NOW,
    ...overrides,
    checkedSchemas,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("desktop updates", () => {
  it("an easy update takes a snapshot, installs, and passes its health check after the restart", async () => {
    const location = install();
    const feed = [release("0.60.0"), release("0.61.0", { schemaVersion: 3 })];
    const before = deps(location, { feed });

    const prepared = await prepareDesktopUpdate(before, { target: "0.61.0" });
    expect(prepared).toMatchObject({ status: "ready", plan: { kind: "compatible", target: "0.61.0", reasons: [], summary: null } });
    const snapshots = listSnapshots(location, NOW);
    expect(snapshots.map((s) => [s.id, s.fromVersion, s.toVersion])).toEqual([[prepared.status === "ready" && prepared.snapshotId, "0.59.0", "0.61.0"]]);
    expect(readUpdateState(location.dataDir, NOW)).toMatchObject({ status: "running", to: "0.61.0" });

    // The bundle was installed and the app started again on 0.61.0.
    const after = deps(location, { feed, current: "0.61.0" });
    expect(await finishDesktopUpdate(after)).toEqual({ status: "updated", from: "0.59.0", to: "0.61.0" });
    expect(after.checkedSchemas).toEqual([3]);
    expect(readUpdateState(location.dataDir, NOW)).toMatchObject({ status: "updated", from: "0.59.0", to: "0.61.0" });
    expect(fs.existsSync(path.join(location.dataDir, DESKTOP_PENDING_FILE))).toBe(false);
    // Checked once; the next launch has nothing to check.
    expect(await finishDesktopUpdate(after)).toEqual({ status: "none" });
  });

  it("a breaking update asks first with the plan's reasons and the card's words, and takes no snapshot until confirmed", async () => {
    const location = install();
    const feed = [release("0.60.0", { kind: "breaking", notes: "Drops the old store." }), release("0.61.0")];
    const d = deps(location, { feed });

    const asked = await prepareDesktopUpdate(d, { target: "0.61.0" });
    expect(asked).toMatchObject({
      status: "needs-confirmation",
      plan: { kind: "breaking", summary: breakingSummary("0.61.0"), reasons: ["0.60.0 is a breaking release: Drops the old store."] },
    });
    expect(listSnapshots(location, NOW)).toEqual([]);
    expect(fs.existsSync(path.join(location.dataDir, DESKTOP_PENDING_FILE))).toBe(false);
    expect(readUpdateState(location.dataDir, NOW)).toMatchObject({ status: "needs-confirmation", reasons: ["0.60.0 is a breaking release: Drops the old store."] });

    expect(await prepareDesktopUpdate(d, { target: "0.61.0", confirmBreaking: true })).toMatchObject({ status: "ready" });
    expect(listSnapshots(location, NOW)).toHaveLength(1);
  });

  it("counts a bundle the feed cannot vouch for as breaking", async () => {
    const location = install();
    expect(await planDesktopUpdate(deps(location, { feed: [release("0.60.0", {}, false)] }), "0.60.0")).toMatchObject({
      kind: "breaking",
      reasons: ["0.60.0 has a release manifest whose signature could not be verified."],
    });
    const unreadable = deps(location, { releases: async () => Promise.reject(new Error("release feed answers 404")) });
    expect(await planDesktopUpdate(unreadable, "0.60.0")).toMatchObject({
      kind: "breaking",
      reasons: ["The release feed could not be read: release feed answers 404"],
    });
    expect(await planDesktopUpdate(deps(location), "0.59.0")).toEqual({ status: "up-to-date", current: "0.59.0" });
  });

  it("does not install while work is running, and takes no snapshot", async () => {
    const location = install();
    const busy: BusyWork[] = [{ kind: "scan", since: NOW.toISOString(), label: "a scan is running" }];
    const result = await prepareDesktopUpdate(deps(location, { feed: [release("0.60.0")], busy }), { target: "0.60.0" });
    expect(result).toEqual({ status: "busy", busy, message: "Waiting to restart: a scan is running." });
    expect(listSnapshots(location, NOW)).toEqual([]);
    expect(fs.existsSync(path.join(location.dataDir, DESKTOP_PENDING_FILE))).toBe(false);
  });

  it("a failed health check after the restart hands back the snapshot, and restoring it puts the data back", async () => {
    const location = install();
    const feed = [release("0.60.0")];
    const prepared = await prepareDesktopUpdate(deps(location, { feed }), { target: "0.60.0" });
    expect(prepared.status).toBe("ready");
    const snapshotId = prepared.status === "ready" ? prepared.snapshotId : "";

    // The new version writes to the store, then fails its check.
    const db = new DatabaseSync(location.dbPath);
    db.prepare("UPDATE fixture_rows SET title = ?").run("Changed by 0.60.0");
    db.close();
    const after = deps(location, { feed, current: "0.60.0", problems: ["/api/health answers 500"] });
    expect(await finishDesktopUpdate(after)).toEqual({
      status: "unhealthy",
      from: "0.59.0",
      to: "0.60.0",
      snapshotId,
      problems: ["/api/health answers 500"],
    });
    expect(readUpdateState(location.dataDir, NOW)).toMatchObject({ status: "failed", snapshotId });

    // The old bundle is back (rollback) and the data from before goes with it.
    const rolledBack = restoreDesktopSnapshot(deps(location), { snapshotId, rollback: true, to: "0.60.0" });
    expect(rolledBack.status).toBe("rolled-back");
    expect(titles(location.dbPath)).toEqual(["Fractional CTO, Example Co"]);
    expect(readUpdateState(location.dataDir, NOW)).toMatchObject({ status: "rolled-back", snapshotId });

    // Back on 0.59.0, Tauri offers 0.60.0 again: it is asked about this time.
    const again = await prepareDesktopUpdate(deps(location, { feed }), { target: "0.60.0" });
    expect(again).toMatchObject({
      status: "needs-confirmation",
      plan: { kind: "breaking", summary: breakingSummary("0.60.0"), reasons: ["0.60.0 failed its health check when it was installed on 2026-12-20."] },
    });
    // Confirmed and healthy this time: the mark is cleared.
    await prepareDesktopUpdate(deps(location, { feed }), { target: "0.60.0", confirmBreaking: true });
    expect(await finishDesktopUpdate(deps(location, { feed, current: "0.60.0" }))).toMatchObject({ status: "updated" });
    expect(fs.existsSync(path.join(location.dataDir, DESKTOP_FAILED_FILE))).toBe(false);
  });

  it("fails the health check when the guarded settings changed, and reports an install that did not happen", async () => {
    const location = install();
    const feed = [release("0.60.0")];
    await prepareDesktopUpdate(deps(location, { feed }), { target: "0.60.0" });
    const changed = deps(location, { feed, current: "0.60.0", guardedSettings: () => "other" });
    expect(await finishDesktopUpdate(changed)).toMatchObject({
      status: "unhealthy",
      problems: ["the schedule, submit policy or kill switch changed during the update"],
    });

    // 0.60.0 failed once, so it now needs the second click.
    await prepareDesktopUpdate(deps(location, { feed }), { target: "0.60.0", confirmBreaking: true });
    expect(await finishDesktopUpdate(deps(location, { feed }))).toEqual({ status: "not-installed", from: "0.59.0", to: "0.60.0" });
    expect(readUpdateState(location.dataDir, NOW)).toMatchObject({ status: "failed" });
  });

  it("a restore of a snapshot that does not exist is reported, not thrown", () => {
    const location = install();
    expect(restoreDesktopSnapshot(deps(location), { snapshotId: "missing" }).status).toBe("restore-failed");
    recordDesktopResult(deps(location), { status: "rollback-failed", to: "0.60.0", message: "The old bundle could not be put back." });
    expect(readUpdateState(location.dataDir, NOW)).toMatchObject({ status: "rollback-failed", from: "0.59.0" });
  });
});
