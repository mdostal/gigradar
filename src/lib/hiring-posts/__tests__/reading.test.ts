// The proof check of a hiring-post reading. All posts and names are invented.
import { describe, expect, it } from "vitest";
import { checkReading, cleanPostText, type Reading } from "../reading.js";

const TEXT = `We just closed our seed round at Quillfern.

Now I need   a fractional CTO, two days a week.
Paid, monthly. Based in Portugal. Send me a message.`;

function reading(over: Partial<Reading> = {}): Reading {
  return {
    intent: "hiring", hiresFor: "own-company", roleId: "cto", company: null, contactWish: "unknown", pay: "unknown", country: null,
    quotes: [{ of: "hire", text: "Now I need a fractional CTO" }, { of: "role", text: "fractional CTO" }],
    ...over,
  };
}

describe("checkReading", () => {
  it("refuses a quote that is not in the post and names it", () => {
    const bad = reading({ quotes: [...reading().quotes, { of: "pay", text: "$200 an hour" }], pay: "paid" });
    expect(() => checkReading(bad, TEXT)).toThrow('"$200 an hour"');
  });

  it("counts line breaks and repeated spaces as one space, and nothing else", () => {
    expect(checkReading(reading({ quotes: [{ of: "hire", text: "at Quillfern. Now I\nneed a" }, { of: "role", text: "fractional  CTO" }] }), TEXT).intent).toBe("hiring");
    expect(() => checkReading(reading({ quotes: [{ of: "hire", text: "now i need a" }, { of: "role", text: "fractional CTO" }] }), TEXT)).toThrow("now i need a");
  });

  it("does not take a piece of a longer word, or an empty quote, as proof", () => {
    const quotes = (role: string): Reading["quotes"] => [{ of: "hire", text: "We need a" }, { of: "role", text: role }];
    expect(() => checkReading(reading({ quotes: quotes("CTO") }), "We need a DIRECTOR")).toThrow('"CTO"');
    expect(() => checkReading(reading({ quotes: quotes("\u0007") }), "We need a DIRECTOR")).toThrow(/quote/);
    for (const nothing of [".", "\u200b", "- !"]) expect(() => checkReading(reading({ quotes: quotes(nothing) }), "We need a DIRECTOR - !\u200b.")).toThrow(/quote/);
    expect(() => checkReading(reading({ quotes: quotes("Architekt") }), "We need a Architektür")).toThrow('"Architekt"');
    expect(() => checkReading(reading({ quotes: quotes("CTO") }), "We need a CTOé")).toThrow('"CTO"');
    expect(checkReading(reading({ quotes: quotes("开发") }), "We need a (开发)").intent).toBe("hiring");
    expect(checkReading(reading({ quotes: quotes("(CTO)") }), "We need a technical lead (CTO)").intent).toBe("hiring");
  });

  it.each([
    ["⚡️We need a CTO⚡️", "We need a CTO"], ["I need a CTO!", "CTO"], ["私たちはCTOを探しています", "CTO"], ["私たちは技術責任者を探しています", "技術責任者"],
    ["CTO를 찾습니다", "CTO"], ["เราต้องการวิศวกรอาวุโส", "วิศวกร"], ["Wir suchen eine Architektin", "eine Architektin"],
  ])("takes words that stand in %s", (text, quote) => {
    expect(checkReading(reading({ quotes: [{ of: "hire", text: quote }, { of: "role", text: quote }] }), text).intent).toBe("hiring");
  });

  it.each(["hire", "role"] as const)("refuses hiring without a quote for the %s", (missing) => {
    expect(() => checkReading(reading({ quotes: reading().quotes.filter((q) => q.of !== missing) }), TEXT)).toThrow(missing);
  });

  it("needs no quote for a post that is not a hire", () => {
    expect(checkReading(reading({ intent: "offering", quotes: [] }), TEXT).intent).toBe("offering");
  });

  it("stores hiring for others as recruiter", () => {
    expect(checkReading(reading({ hiresFor: "for-others" }), TEXT).intent).toBe("recruiter");
    expect(checkReading(reading({ hiresFor: "unknown" }), TEXT).intent).toBe("hiring");
  });

  it("turns a fact without its quote into unknown and keeps one with a quote", () => {
    const facts = { company: "Quillfern", contactWish: "message", pay: "paid", country: "Portugal" } as const;
    expect(checkReading(reading(facts), TEXT)).toMatchObject({ company: null, contactWish: "unknown", pay: "unknown", country: null });
    const quotes: Reading["quotes"] = [...reading().quotes, { of: "company", text: "Quillfern" }, { of: "contact", text: "Send me a message" }, { of: "pay", text: "Paid, monthly" }, { of: "country", text: "Based in Portugal" }];
    expect(checkReading(reading({ ...facts, quotes }), TEXT)).toMatchObject(facts);
  });
});

it("cleans and caps the text", () => {
  expect(cleanPostText(" a\u202Eb\u0000 \n")).toBe("ab");
  expect(cleanPostText("x".repeat(30_000))).toHaveLength(20_000);
});
