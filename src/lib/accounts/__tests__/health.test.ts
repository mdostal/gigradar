import { describe, expect, it } from "vitest";

import type { AccountConfig } from "../../types.js";
import { accountHealth, DEFAULT_HEALTH_THRESHOLDS, linkedSourceIds, linkedTrackerIds, type HealthInputs } from "../health.js";

// Invented accounts only.
const NOW = new Date("2026-06-10T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function inputs(overrides: Partial<HealthInputs> = {}): HealthInputs {
  return {
    now: NOW,
    sources: [
      { id: "wellfound", enabled: true },
      { id: "linkedin", enabled: true },
      { id: "linkedin-feed", enabled: false },
    ],
    activeTrackers: new Map([["wellfound", "wellfound"], ["linkedin", "linkedin-feed"]]),
    sessions: new Map(),
    trackerRuns: new Map(),
    lastSeen: new Map(),
    profileSnapshots: new Map(),
    ...DEFAULT_HEALTH_THRESHOLDS,
    ...overrides,
  };
}

const wellfound: AccountConfig = { id: "wf-test", platform: "wellfound", profileUrl: "https://wellfound.com/u/test-person" };

describe("linked ids", () => {
  it("default to the configured sources and active trackers the platform lists", () => {
    const linkedin: AccountConfig = { id: "li-test", platform: "linkedin" };
    expect(linkedSourceIds(linkedin, ["wellfound", "linkedin", "linkedin-feed"])).toEqual(["linkedin", "linkedin-feed"]);
    expect(linkedTrackerIds(linkedin, ["wellfound", "linkedin"])).toEqual(["linkedin"]);
  });

  it("use the account's own lists when given", () => {
    const a: AccountConfig = { id: "x", platform: "linkedin", sourceIds: ["linkedin"], trackerIds: [] };
    expect(linkedSourceIds(a, ["linkedin", "linkedin-feed"])).toEqual(["linkedin"]);
    expect(linkedTrackerIds(a, ["linkedin"])).toEqual([]);
  });

  it("link a custom platform by its own id", () => {
    expect(linkedSourceIds({ id: "c", platform: "my-board" }, ["my-board", "other"])).toEqual(["my-board"]);
  });
});

describe("accountHealth", () => {
  it("is unknown when nothing has reported yet", () => {
    const h = accountHealth(wellfound, inputs());
    expect(h.overall).toBe("unknown");
    expect(h.signals.map((s) => [s.kind, s.status])).toEqual([
      ["session", "never"],
      ["tracker-sync", "never"],
      ["source-scan", "never"],
      ["profile-snapshot", "never"],
    ]);
  });

  it("is healthy when the session, sync and scan are current", () => {
    const h = accountHealth(wellfound, inputs({
      sessions: new Map([["wellfound", { readiness: "connected", expiresAt: NOW.getTime() + 30 * 86_400_000 }]]),
      trackerRuns: new Map([["wellfound", { last: { ranAt: hoursAgo(2), outcome: "ok" }, lastOk: { ranAt: hoursAgo(2) } }]]),
      lastSeen: new Map([["wellfound", hoursAgo(5)]]),
      profileSnapshots: new Map([["wf-test", hoursAgo(24)]]),
    }));
    expect(h.overall).toBe("healthy");
    expect(h.signals.every((s) => s.status === "ok")).toBe(true);
  });

  it("needs attention when the session needs sign-in", () => {
    const h = accountHealth(wellfound, inputs({ sessions: new Map([["wellfound", { readiness: "needs-login", expiresAt: null }]]) }));
    expect(h.overall).toBe("attention");
    expect(h.signals[0]).toMatchObject({ kind: "session", status: "attention" });
  });

  it("warns before a saved session expires, and flags an expired one", () => {
    const soon = accountHealth(wellfound, inputs({ sessions: new Map([["wellfound", { readiness: "connected", expiresAt: NOW.getTime() + 10 * 3_600_000 }]]) }));
    expect(soon.signals[0]).toMatchObject({ status: "attention", detail: "Saved session expires in 10 h." });
    const gone = accountHealth(wellfound, inputs({ sessions: new Map([["wellfound", { readiness: "connected", expiresAt: NOW.getTime() - 1 }]]) }));
    expect(gone.signals[0]).toMatchObject({ status: "attention", detail: "Saved session has expired." });
  });

  it("flags a failed or stale tracker sync", () => {
    const failed = accountHealth(wellfound, inputs({
      trackerRuns: new Map([["wellfound", { last: { ranAt: hoursAgo(1), outcome: "needs-sign-in" }, lastOk: { ranAt: hoursAgo(80) } }]]),
    }));
    expect(failed.signals.find((s) => s.kind === "tracker-sync")).toMatchObject({ status: "attention", at: hoursAgo(1) });
    const stale = accountHealth(wellfound, inputs({
      trackerRuns: new Map([["wellfound", { last: { ranAt: hoursAgo(40), outcome: "ok" }, lastOk: { ranAt: hoursAgo(40) } }]]),
    }));
    expect(stale.signals.find((s) => s.kind === "tracker-sync")?.status).toBe("stale");
    expect(stale.overall).toBe("attention");
  });

  it("flags a sync whose page could not be read, even right after an ok run", () => {
    const h = accountHealth(wellfound, inputs({
      trackerRuns: new Map([["wellfound", { last: { ranAt: hoursAgo(1), outcome: "parse-failed" }, lastOk: { ranAt: hoursAgo(2) } }]]),
    }));
    expect(h.signals.find((s) => s.kind === "tracker-sync")).toMatchObject({
      status: "attention",
      at: hoursAgo(1),
      detail: "Last sync could not read the page (the board may have changed its layout).",
    });
    expect(h.overall).toBe("attention");
  });

  it("honours the configured tracker stale threshold", () => {
    const h = accountHealth(wellfound, inputs({
      trackerStaleAfterHours: 48,
      trackerRuns: new Map([["wellfound", { last: { ranAt: hoursAgo(40), outcome: "ok" }, lastOk: { ranAt: hoursAgo(40) } }]]),
    }));
    expect(h.signals.find((s) => s.kind === "tracker-sync")?.status).toBe("ok");
  });

  it("flags a source that stopped returning gigs", () => {
    const h = accountHealth(wellfound, inputs({ lastSeen: new Map([["wellfound", hoursAgo(100)]]) }));
    expect(h.signals.find((s) => s.kind === "source-scan")).toMatchObject({ status: "stale", at: hoursAgo(100) });
  });

  it("flags an old profile snapshot", () => {
    const h = accountHealth(wellfound, inputs({ profileSnapshots: new Map([["wf-test", hoursAgo(24 * 45)]]) }));
    expect(h.signals.find((s) => s.kind === "profile-snapshot")?.status).toBe("stale");
  });

  it("treats a disabled source as not applicable and a missing one as needing attention", () => {
    const li = accountHealth({ id: "li-test", platform: "linkedin" }, inputs({
      sessions: new Map([["linkedin", { readiness: "no-login-needed", expiresAt: null }]]),
      lastSeen: new Map([["linkedin", hoursAgo(3)]]),
    }));
    expect(li.signals.find((s) => s.subject === "linkedin-feed" && s.kind === "session")?.status).toBe("not-applicable");
    expect(li.signals.find((s) => s.subject === "linkedin" && s.kind === "session")?.status).toBe("not-applicable");
    expect(li.overall).toBe("healthy");

    const missing = accountHealth({ id: "m", platform: "wellfound", sourceIds: ["not-configured"] }, inputs());
    expect(missing.signals[0]).toMatchObject({ kind: "session", subject: "not-configured", status: "attention" });
  });
});
