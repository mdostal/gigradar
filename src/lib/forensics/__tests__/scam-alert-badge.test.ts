import { describe, expect, it } from "vitest";
import type { ScamAlertSummary } from "../../types.js";
import { scamAlertBadge } from "../scam-alert-badge.js";

function alert(overrides: Partial<ScamAlertSummary> = {}): ScamAlertSummary {
  return {
    key: "domain:example.test", domain: "example.test", entityName: "Example", verdict: "caution", riskScore: 40,
    signals: [{ code: "young-domain", severity: "caution", label: "Young domain", detail: "registered 20 days ago" }],
    rdapCreatedAt: null, rdapCountry: null, userDisposition: null, dispositionNote: null, checkedAt: "2026-12-19T00:00:00Z",
    ...overrides,
  };
}

describe("scamAlertBadge (PANT-2905)", () => {
  it("names the verdict in plain words with a matching tone", () => {
    expect(scamAlertBadge(alert({ verdict: "high_risk" }))).toMatchObject({ label: "Scam risk", tone: "danger" });
    expect(scamAlertBadge(alert({ verdict: "caution" }))).toMatchObject({ label: "Verify company", tone: "warn" });
    expect(scamAlertBadge(alert({ verdict: "verified" }))).toMatchObject({ label: "Company verified", tone: "ok" });
    expect(scamAlertBadge(alert({ verdict: "unknown" }))).toMatchObject({ label: "Company unchecked", tone: "muted" });
  });

  it("reads Blocked for a company the user blocked, even with a verified verdict", () => {
    expect(scamAlertBadge(alert({ verdict: "verified", userDisposition: "blocked" }))).toMatchObject({ label: "Blocked company", tone: "danger" });
  });

  it("mutes a dismissed alert", () => {
    expect(scamAlertBadge(alert({ verdict: "high_risk", userDisposition: "dismissed" }))).toMatchObject({ tone: "muted" });
  });

  it("puts every signal and the user's note in the tooltip, no emoji in the label", () => {
    const b = scamAlertBadge(alert({ dispositionNote: "Called them" }));
    expect(b.title).toBe("Young domain: registered 20 days ago\nYour note: Called them");
    for (const v of ["high_risk", "caution", "verified", "unknown"] as const) {
      expect(scamAlertBadge(alert({ verdict: v })).label).toMatch(/^[A-Za-z ]+$/);
    }
  });
});
