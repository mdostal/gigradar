import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fakeVotum } from "../../votum/testing/fake-votum.js";
import { setMarker } from "../../outreach/marker.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { getPluginRegistrySnapshot, votumStatus } from "../registry.js";

const none = () => ({});
const temp = useTempDb("plugins");
beforeEach(() => { vi.stubEnv("GIGRADAR_DB_PATH", String(temp.db().prepare("PRAGMA database_list").get()!.file)); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("getPluginRegistrySnapshot", () => {
  it("registers all 5 declarative plugin slots with expected security boundaries", async () => {
    const snap = await getPluginRegistrySnapshot({}, none);
    const ids = snap.plugins.map((p) => p.id);
    expect(ids).toEqual(["cardea", "recordings", "mnemosyne", "votum", "janus"]);

    const cardea = snap.plugins.find((p) => p.id === "cardea")!;
    expect(cardea.readOnly).toBe(true);
    expect(cardea.untrustedBoundary).toBe(true);
    expect(cardea.health).toBe("unconfigured");
    expect(snap.plugins.find((p) => p.id === "votum")!.failClosed).toBe(true);
  });

  it("marks plugins connected when their environment variables are configured", async () => {
    const snap = await getPluginRegistrySnapshot({
      CARDEA_API_URL: "http://127.0.0.1:8710",
      CIRCLEBACK_API_KEY: "cb-test",
      FATHOM_API_KEY: "fathom-test",
      MNEMOSYNE_URL: "http://mnemosyne:8477",
      VOTUM_API_URL: "http://votum:8750",
    }, none);
    const rec = snap.plugins.find((p) => p.id === "recordings")!;
    expect(rec.statusDetail).toContain("Circleback");
    expect(rec.statusDetail).toContain("Fathom");
    // An address alone says nothing about whether Votum is on (PANT-3743).
    expect(snap.activeCount).toBe(4);
    expect(snap.plugins.find((p) => p.id === "votum")!.healthLabel).toBe("off");
  });
});

describe("votumStatus", () => {
  it("says off, on and can't be reached, from the setting and Votum's own answer", async () => {
    const votum = await fakeVotum();
    try {
      const setting = { enabled: true, person: "alice@example.com", ...votum.settings };
      expect(await votumStatus(none)).toMatchObject({ health: "unconfigured", healthLabel: "off" });
      expect(await votumStatus(() => ({ outreachApproval: { ...setting, enabled: false } }))).toMatchObject({ healthLabel: "off" });
      expect(await votumStatus(() => ({ outreachApproval: setting }))).toMatchObject({ health: "connected", healthLabel: "on" });
      await votum.stop();
      // The answer is kept for some seconds.
      expect(await votumStatus(() => ({ outreachApproval: setting }))).toMatchObject({ healthLabel: "on" });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11_000);
      const down = await votumStatus(() => ({ outreachApproval: setting }));
      expect(down).toMatchObject({ health: "fail_closed", healthLabel: "can't be reached" });
      expect(down.statusDetail).toContain("nothing is sent");
    } finally {
      vi.restoreAllMocks();
      await votum.close();
    }
  });

  it("does not hold a page up when Votum hangs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "votum-hangs-"));
    const server = net.createServer(() => {});
    const socket = path.join(dir, "votum.sock");
    await new Promise<void>((done) => server.listen(socket, done));
    try {
      const started = performance.now();
      const status = await votumStatus(() => ({ outreachApproval: { enabled: true, person: "alice@example.com", socket, openerFile: path.join(dir, "opener.token") } }));
      expect(status).toMatchObject({ health: "fail_closed", healthLabel: "can't be reached" });
      expect(performance.now() - started).toBeLessThan(1_200);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true });
    }
  });

  it("says when the setting vanished, and how to repair it", async () => {
    setMarker({ enabled: true, person: "alice@example.com", socket: "/run/v/votum.sock", openerFile: "/run/v/opener.token" }, { db: temp.db() });
    const lost = await votumStatus(none);
    expect(lost).toMatchObject({ health: "fail_closed", healthLabel: "needs repair" });
    expect(lost.statusDetail).toContain("npm run outreach:approval -- on");
  });

  it("does not call a broken setting or an unreadable config off", async () => {
    expect((await votumStatus(() => ({ outreachApproval: { enabled: true } }))).health).toBe("fail_closed");
    expect((await votumStatus(() => { throw new Error("vault"); })).health).toBe("fail_closed");
  });
});
