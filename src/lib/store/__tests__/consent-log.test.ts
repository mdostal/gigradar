// consent_log (PANT-1865): every consent given or declined for the
// applicant, verbatim, append-only.
import { describe, expect, it } from "vitest";
import * as consentLog from "../consent-log.js";
import { listConsents, logConsent } from "../consent-log.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("consent-log");
const PRIVACY = "I have read and agree to the Example Robotics Candidate Privacy Notice.";

describe("consent log", () => {
  it("records the wording verbatim with the decision and what decided it", () => {
    const row = logConsent(
      { gigKey: "src:1", platform: "greenhouse", consentText: PRIVACY, decision: "given", source: "answer-memory:privacy-notice" },
      { db: t.db(), now: at(0) },
    );
    expect(row).toEqual({
      id: row.id,
      gigKey: "src:1",
      platform: "greenhouse",
      consentText: PRIVACY,
      decision: "given",
      source: "answer-memory:privacy-notice",
      createdAt: at(0),
    });
  });

  it("appends: the same consent on the same posting twice is two rows", () => {
    const input = { gigKey: "src:1", platform: "greenhouse", consentText: PRIVACY, decision: "given" as const, source: "answer-memory:privacy-notice" };
    logConsent(input, { db: t.db(), now: at(0) });
    logConsent({ ...input, decision: "declined", source: "config-rule:marketing" }, { db: t.db(), now: at(1) });
    expect(listConsents({}, { db: t.db() }).map((c) => c.decision)).toEqual(["declined", "given"]);
  });

  it("exports nothing that updates or deletes", () => {
    expect(Object.keys(consentLog).sort()).toEqual(["listConsents", "logConsent"]);
  });

  it("filters by gig, platform, decision and time", () => {
    logConsent({ gigKey: "src:1", platform: "greenhouse", consentText: PRIVACY, decision: "given", source: "s" }, { db: t.db(), now: at(0) });
    logConsent({ gigKey: "src:2", platform: "lever", consentText: "Send me job alerts", decision: "declined", source: "s" }, { db: t.db(), now: at(10) });
    expect(listConsents({ gigKey: "src:1" }, { db: t.db() })).toHaveLength(1);
    expect(listConsents({ platform: "lever" }, { db: t.db() })).toHaveLength(1);
    expect(listConsents({ decision: "declined" }, { db: t.db() }).map((c) => c.gigKey)).toEqual(["src:2"]);
    expect(listConsents({ sinceIso: at(5) }, { db: t.db() }).map((c) => c.gigKey)).toEqual(["src:2"]);
    expect(listConsents({ limit: 1 }, { db: t.db() })).toHaveLength(1);
  });

  it("refuses blank wording or an unknown decision", () => {
    expect(() => logConsent({ gigKey: "src:1", platform: "greenhouse", consentText: " ", decision: "given", source: "s" }, { db: t.db() })).toThrow(/consent text/);
    expect(() =>
      logConsent({ gigKey: "src:1", platform: "greenhouse", consentText: PRIVACY, decision: "maybe" as "given", source: "s" }, { db: t.db() }),
    ).toThrow();
  });
});
