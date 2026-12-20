// The email-vs-portal dedupe rule (PANT-3193) against recorded-shape fixture emails. Everything is invented.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { baseDomain, matchNotificationEmail, type PlatformThreadRef } from "../platform-dedupe.js";

interface Fixture {
  threads: Array<Omit<PlatformThreadRef, "messageTimes"> & { messageTimes: string[] }>;
  platformDomains: Record<string, string[]>;
  emails: Array<{
    name: string;
    expect: { threadKey: string; match: string } | null;
    email: { id: string; sender: string; subject: string; receivedAt: string; links: string[] };
  }>;
}

const fixture = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "fixtures", "platform-notification-emails.json"), "utf8"),
) as Fixture;
const threads: PlatformThreadRef[] = fixture.threads.map((t) => ({ ...t, messageTimes: t.messageTimes.map((x) => Date.parse(x)) }));

describe("matchNotificationEmail", () => {
  for (const { name, expect: expected, email } of fixture.emails) {
    it(name, () => {
      const result = matchNotificationEmail({ ...email, receivedAt: Date.parse(email.receivedAt) }, threads, {
        platformDomains: fixture.platformDomains,
      });
      expect(result ?? null).toEqual(expected);
    });
  }

  it("does not trust a short thread id found in a link", () => {
    const short = [{ ...threads[0]!, externalThreadId: "12", deepLink: "https://app.exampleboard.test/c/12" }];
    expect(matchNotificationEmail({
      id: "x", sender: "n@exampleboard.test", subject: "Weekly digest", receivedAt: Date.parse("2026-11-20T00:00:00Z"),
      links: ["https://app.exampleboard.test/jobs/12"],
    }, short)).toBeUndefined();
  });

  it("matches on a domain-only sender", () => {
    expect(matchNotificationEmail({
      id: "x", sender: "mail.exampleboard.test", subject: "Jordan Sample sent you a message",
      receivedAt: Date.parse("2026-11-03T14:30:00Z"), links: [],
    }, threads, { platformDomains: fixture.platformDomains })).toEqual({ threadKey: "1", match: "subject-sender" });
  });

  it("is pure: the same input gives the same answer", () => {
    const email = { ...fixture.emails[0]!.email, receivedAt: Date.parse(fixture.emails[0]!.email.receivedAt) };
    expect(matchNotificationEmail(email, threads)).toEqual(matchNotificationEmail(email, threads));
  });
});

describe("baseDomain", () => {
  it("keeps the registrable part", () => {
    expect(baseDomain("mail.app.example.test")).toBe("example.test");
    expect(baseDomain("x.example.co.uk")).toBe("example.co.uk");
    expect(baseDomain("example.test")).toBe("example.test");
  });
});
