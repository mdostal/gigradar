import { describe, expect, it } from "vitest";
import { ConfigObjectSchema } from "../../config/schema.js";
import { checkApplication, applicationProblems } from "../application.js";
import { outboundProfile, sanitizeOutboundText, verifyOutboundDraft } from "../sanitize.js";
import type { Gig } from "../../types.js";

describe("outbound text", () => {
  it("accounts for fixes and preserves legal whitespace", () => {
    const result = sanitizeOutboundText("“‘Hi’”—–…•\u00a0\u202f\t\r\n\u200b\u200b\ufeff", "ascii-strict");
    expect(result.sanitized).toBe('"\'Hi\'"---...-  \t\r\n');
    expect(result.replacements).toContainEqual({ from: "\u200b", to: "", count: 2 });
    expect(sanitizeOutboundText(result.sanitized, "ascii-strict").changed).toBe(false);
  });

  it("matches domain boundaries and adds configured domains without replacing defaults", () => {
    const settings = ConfigObjectSchema.shape.outbound.parse({ asciiOnlyDomains: ["Relay.test"] });
    for (const recipient of ["x@wellfound.com", "X <a@REMAIL.WELLFOUND.COM>", "x@sub.relay.test"]) {
      expect(outboundProfile({ recipient, ...settings })).toBe("ascii-strict");
    }
    expect(outboundProfile({ recipient: "x@notwellfound.com" })).toBe("utf8-clean");
    expect(verifyOutboundDraft({ body: "Café — 東京" })).toMatchObject({ body: "Café — 東京", warnings: [] });
    expect(verifyOutboundDraft({ body: "Café", platform: "legacy-ats" }).warnings).toContain("non-ASCII text");
  });

  it.each(["�", "â€”", "â€™", "Ã©", "???", "a\u200db", "\ufeff", "{{name}}", "[INSERT intro]", "[Recipient name]", "TBD",
    "=?UTF-8?B?bad", "=?UTF-8?Q?=GG", "Content-Transfer-Encoding: base64", "=E2=80=94"])("flags %j in either field", bad => {
    expect(verifyOutboundDraft({ body: bad }).warnings.length).toBeGreaterThan(0);
    expect(verifyOutboundDraft({ body: "Hi", subject: bad }).warnings.length).toBeGreaterThan(0);
  });

  it("checks cover and answers against the ATS host and catches stale drafts", () => {
    const gig = { sourceId: "board", url: "https://board.test", applyUrl: "https://ats.test/jobs" } as Gig;
    const settings = { asciiOnlyDomains: ["ats.test"] };
    const original = { coverText: "Hi—", answers: { why: "I’m ready" } };
    const saved = checkApplication(original, gig, settings);
    expect(saved).toMatchObject({ coverText: "Hi--", answers: { why: "I'm ready" } });
    expect(saved.sanitizedChanges).toHaveLength(2);
    expect(applicationProblems(original, gig, settings)).not.toEqual([]);
    expect(applicationProblems(saved, gig, settings)).toEqual([]);
    expect(applicationProblems({ ...saved, answers: { why: "Hi???" } }, gig, settings)).toContain("possible mojibake");
  });
});
