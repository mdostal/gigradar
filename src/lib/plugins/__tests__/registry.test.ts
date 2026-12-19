import { describe, expect, it } from "vitest";
import { getPluginRegistrySnapshot } from "../registry.js";

describe("getPluginRegistrySnapshot", () => {
  it("registers all 5 declarative plugin slots with expected security boundaries", () => {
    const snap = getPluginRegistrySnapshot({});
    const ids = snap.plugins.map((p) => p.id);
    expect(ids).toEqual(["cardea", "recordings", "mnemosyne", "votum", "janus"]);

    const cardea = snap.plugins.find((p) => p.id === "cardea")!;
    expect(cardea.readOnly).toBe(true);
    expect(cardea.untrustedBoundary).toBe(true);
    expect(cardea.health).toBe("unconfigured");

    const votum = snap.plugins.find((p) => p.id === "votum")!;
    expect(votum.failClosed).toBe(true);
    expect(votum.health).toBe("fail_closed");
    expect(snap.failClosedCount).toBe(1);
  });

  it("marks plugins connected when their environment variables are configured", () => {
    const snap = getPluginRegistrySnapshot({
      CARDEA_API_URL: "http://127.0.0.1:8710",
      CIRCLEBACK_API_KEY: "cb-test",
      FATHOM_API_KEY: "fathom-test",
      MNEMOSYNE_URL: "http://mnemosyne:8477",
      VOTUM_API_URL: "http://votum:8750",
    });
    expect(snap.activeCount).toBe(5);
    expect(snap.failClosedCount).toBe(0);
    const rec = snap.plugins.find((p) => p.id === "recordings")!;
    expect(rec.statusDetail).toContain("Circleback");
    expect(rec.statusDetail).toContain("Fathom");
  });
});
