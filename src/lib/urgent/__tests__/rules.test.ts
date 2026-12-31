import { describe, expect, it } from "vitest";
import { asksByTomorrow, claimsAccountProblem, nextOpening, saysOffer, within48Hours, workReady } from "../rules.js";
import { URGENT_KINDS, urgentSettingsFrom } from "../settings.js";

const NOW = "2026-07-09T12:00:00.000Z"; // a Thursday
const CHICAGO = "America/Chicago";

describe("rules", () => {
  it("an offer, but not a refusal that mentions one", () => {
    expect(saysOffer("We are pleased to offer you the role.")).toBe(true);
    expect(saysOffer("Congratulations, you got the role!")).toBe(true);
    expect(saysOffer("We are not able to extend an offer at this time.")).toBe(false);
    expect(saysOffer("Thanks for applying; we will review and get back to you.")).toBe(false);
  });

  it("an answer due today or tomorrow, in the owner's zone", () => {
    expect(asksByTomorrow("Please confirm by tomorrow.", NOW, "UTC")).toBe("2026-07-10");
    expect(asksByTomorrow("Can you sign by end of day?", NOW, "UTC")).toBe("2026-07-09");
    expect(asksByTomorrow("Please reply by Friday.", NOW, "UTC")).toBe("2026-07-10");
    expect(asksByTomorrow("Please reply by Monday.", NOW, "UTC")).toBeUndefined();
    expect(asksByTomorrow("We will meet tomorrow.", NOW, "UTC")).toBeUndefined(); // nothing asked
    // 02:00 UTC on the 10th is still the 9th in Chicago: "tomorrow" is the 10th there.
    expect(asksByTomorrow("Please confirm by tomorrow.", "2026-07-10T02:00:00Z", CHICAGO)).toBe("2026-07-10");
  });

  it("paid work ready to start or about to lapse", () => {
    expect(workReady("The purchase order has been issued, you are cleared to start.", NOW, "UTC")).toBe("start");
    expect(workReady("Your contract expires on July 12.", NOW, "UTC")).toBe("lapse");
    expect(workReady("Your contract expires on September 30.", NOW, "UTC")).toBeUndefined();
  });

  it("mail that claims an account problem", () => {
    expect(claimsAccountProblem("Payment failed", "")).toBe(true);
    expect(claimsAccountProblem("Hello", "Nice to meet you.")).toBe(false);
  });

  it("48 hours and the owner's hours", () => {
    expect(within48Hours("2026-07-11T11:00:00Z", NOW)).toBe(true);
    expect(within48Hours("2026-07-11T13:00:00Z", NOW)).toBe(false);
    expect(within48Hours("2026-07-09T11:00:00Z", NOW)).toBe(false);
    expect(nextOpening(NOW, undefined, "UTC")).toBe(NOW);
    expect(nextOpening(NOW, { from: "09:00", to: "20:00" }, "UTC")).toBe(NOW);
    // 07:00 in Chicago is before 09:00 there, so it waits:
    expect(nextOpening("2026-07-09T12:00:00Z", { from: "09:00", to: "20:00" }, CHICAGO)).toBe("2026-07-09T14:00:00.000Z");
    expect(nextOpening("2026-07-09T23:00:00Z", { from: "22:00", to: "06:00" }, "UTC")).toBe("2026-07-09T23:00:00Z");
  });
});

describe("settings", () => {
  it("off unless switched on, every kind by default, sane fallbacks", () => {
    expect(urgentSettingsFrom({})).toEqual({ enabled: false, kinds: URGENT_KINDS, timeZone: "UTC", blockedRunMinutes: 60 });
    const s = urgentSettingsFrom({ profile: { timezone: CHICAGO }, urgentAlerts: { enabled: true, kinds: ["offer", "nonsense"], hours: { from: "9:00", to: "20:00" }, send: { url: "ftp://x", token: "env:T" } } });
    expect(s).toEqual({ enabled: true, kinds: ["offer"], timeZone: CHICAGO, blockedRunMinutes: 60 });
  });
});
