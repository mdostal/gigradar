import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadUpdateOverview } from "../overview.js";
import type { ServiceLayout } from "../service-host.js";
import { writeUpdateRequest, writeUpdateState } from "../state.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function layout(): ServiceLayout {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-overview-")));
  dirs.push(root);
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir);
  return {
    root,
    current: path.join(root, "current"),
    releases: path.join(root, "releases"),
    holdFile: path.join(root, "update.hold"),
    location: { dataDir, dbPath: path.join(dataDir, "gigs.db") },
    dashboardPort: 3917,
    feedUrl: "https://example.invalid/release-feed.json",
  };
}

describe("loadUpdateOverview", () => {
  it("reports a feed it cannot read instead of failing, and no service install without the link", async () => {
    const where = layout();
    const overview = await loadUpdateOverview({ layout: where, running: "0.1.0", fetch: (async () => new Response("", { status: 404 })) as typeof fetch });
    expect(overview).toMatchObject({ running: "0.1.0", plan: null, checkError: "the release feed answered 404", canUpdate: false, pending: false, last: null, snapshots: [] });
  });

  it("reads the last result and a waiting request on a service install", async () => {
    const where = layout();
    const checkout = path.join(where.root, "checkout");
    fs.mkdirSync(checkout);
    fs.symlinkSync(checkout, where.current);
    writeUpdateState(where.location.dataDir, { status: "updated", from: "0.1.0", to: "0.2.0", at: "2026-12-01T10:00:00.000Z", message: "Updated to 0.2.0." });
    writeUpdateRequest(where.root, { action: "update", target: "0.3.0", confirmBreaking: false, requestedAt: "2026-12-01T11:00:00.000Z" });
    expect(() => writeUpdateRequest(where.root, { action: "restore", snapshotId: "x", confirmBreaking: false, requestedAt: "2026-12-01T11:00:00.000Z" })).toThrow(/already waiting/);

    const feed = { releases: [{ version: "0.3.0", manifest: "{}", signature: crypto.randomBytes(64).toString("base64") }] };
    const overview = await loadUpdateOverview({ layout: where, running: "0.2.0", fetch: (async () => Response.json(feed)) as typeof fetch });
    expect(overview).toMatchObject({ canUpdate: true, pending: true, plan: null, checkError: null, last: { status: "updated", to: "0.2.0" } });
  });
});
