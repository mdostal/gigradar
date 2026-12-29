// Offer comparison (#725). Every company, figure and letter here is invented.
import { describe, expect, it } from "vitest";

import {
  OfferSchema,
  compareOffers,
  lookBackOffer,
  monthsBetween,
  OfferDraftSchema,
  MAX_LETTER_LENGTH,
  offerFourYears,
  readOfferLetter,
  vestEvents,
  VestingSchema,
  type Figure,
  type OfferInput,
} from "../index.js";
import { openIsolatedDb } from "../../store/db.js";
import { deleteOffer, getOffer, listOffers, saveOfferDraft } from "../../store/offers.js";

const letter = (value: number): Figure => ({ value, source: "letter" });
const looked = (value: number, asOf: string): Figure => ({ value, source: "looked-up", lookedUpFrom: "test fixture quote", asOf });
const flat = { baseRaisePct: { value: 0, source: "estimate" as const }, sharePriceGrowthPct: { value: 0, source: "estimate" as const } };

function offer(input: Partial<OfferInput> = {}) {
  return OfferSchema.parse({ label: "Examplar Co", startDate: "2027-01-04", base: letter(100_000), ...input });
}

function grantRow(o: ReturnType<typeof offerFourYears>, scenario: "no-growth" | "expected" | "equity-zero" = "no-growth") {
  return o.scenarios[scenario].rows.find((r) => r.key.startsWith("grant-"))!;
}

describe("vesting by the real schedule", () => {
  it("releases a standard 4-year, 1-year-cliff monthly grant as 25% at the cliff, then monthly", () => {
    const events = vestEvents(VestingSchema.parse({}));
    expect(events[0]).toEqual({ month: 12, fraction: 0.25 });
    expect(events).toHaveLength(37);
    expect(events.reduce((a, e) => a + e.fraction, 0)).toBeCloseTo(1, 10);
  });

  it("follows a back-loaded 5/15/40/40 schedule instead of an even split", () => {
    const o = offer({
      grants: [
        {
          kind: "rsu",
          company: "public",
          shares: letter(1000),
          marketPrice: looked(100, "2026-12-01"),
          vesting: { everyMonths: 6, cliffMonths: 12, yearPercents: [5, 15, 40, 40] },
        },
      ],
    });
    const row = grantRow(offerFourYears(o, flat));
    expect(row.years).toEqual([5_000, 15_000, 40_000, 40_000]);
    expect(row.total).toBe(100_000);
    expect(row.sources).toEqual(["letter", "looked-up"]);
  });

  it("rejects year percents that do not add up to 100", () => {
    expect(VestingSchema.safeParse({ yearPercents: [10, 20, 30, 30] }).success).toBe(false);
  });

  it("does not count shares vesting after year 4 and says so", () => {
    const o = offer({
      grants: [{ kind: "rsu", company: "public", shares: letter(1000), marketPrice: looked(10, "2026-12-01"), vesting: { totalMonths: 60 } }],
    });
    const r = offerFourYears(o, flat);
    expect(grantRow(r).total).toBe(8_000);
    expect(r.warnings.some((w) => w.includes("20% of the grant vests after year 4"))).toBe(true);
  });
});

describe("sign-on by the year it is paid", () => {
  it("splits a sign-on paid over two years", () => {
    const o = offer({ signOn: [{ year: 1, amount: letter(20_000) }, { year: 2, amount: letter(10_000) }] });
    const r = offerFourYears(o, flat);
    const row = r.scenarios["no-growth"].rows.find((x) => x.key === "sign-on")!;
    expect(row.years).toEqual([20_000, 10_000, 0, 0]);
    expect(r.scenarios["no-growth"].years).toEqual([120_000, 110_000, 100_000, 100_000]);
  });

  it("reads a two-installment sign-on from a letter as two yearly payments", () => {
    const d = readOfferLetter("You will receive a sign-on bonus of $30,000, paid in two equal installments.");
    expect(d.offer.signOn).toEqual([
      { year: 1, amount: { value: 15_000, source: "letter", note: "2 equal yearly payments of 30000" } },
      { year: 2, amount: { value: 15_000, source: "letter", note: "2 equal yearly payments of 30000" } },
    ]);
  });

  it("reads explicit first- and second-year sign-on amounts from a letter", () => {
    const d = readOfferLetter("Your signing bonus is $20,000 payable in your first year and $10,000 in your second year.");
    expect(d.offer.signOn?.map((s) => [s.year, s.amount.value])).toEqual([
      [1, 20_000],
      [2, 10_000],
    ]);
  });
});

describe("options with a strike price", () => {
  const option = (strike: number, market: number) =>
    offer({
      grants: [
        { kind: "option", company: "public", shares: letter(4000), strikePrice: letter(strike), marketPrice: looked(market, "2026-12-01"), vesting: {} },
      ],
    });

  it("counts only the share price above the strike", () => {
    const row = grantRow(offerFourYears(option(10, 25), flat));
    expect(row.years).toEqual([15_000, 15_000, 15_000, 15_000]);
    expect(row.total).toBe(60_000);
  });

  it("values underwater options at 0 and warns", () => {
    const r = offerFourYears(option(30, 25), flat);
    expect(grantRow(r).total).toBe(0);
    expect(r.warnings.some((w) => w.includes("worth 0 today"))).toBe(true);
  });

  it("requires a strike price on an option grant", () => {
    expect(() => option(10, 25)).not.toThrow();
    expect(() =>
      offer({ grants: [{ kind: "option", company: "public", shares: letter(1), marketPrice: looked(1, "2026-12-01"), vesting: {} }] }),
    ).toThrow(/strike/);
  });

  it("never counts the preferred price; private equity sits apart from cash, marked cannot be sold today", () => {
    const o = offer({
      grants: [
        {
          kind: "option",
          company: "private",
          shares: letter(4000),
          strikePrice: letter(2),
          preferredPrice: letter(50),
          commonPrice: { value: 8, source: "estimate", note: "last 409A" },
          vesting: {},
        },
      ],
    });
    const r = offerFourYears(o, flat);
    const s = r.scenarios["no-growth"];
    expect(grantRow(r).kind).toBe("private-equity");
    expect(grantRow(r).note).toContain("cannot be sold today");
    expect(s.totals.privateEquity).toBe(24_000); // 4000 x (8 - 2), not 4000 x (50 - 2)
    expect(s.totals.total).toBe(400_000); // cash only
    expect(r.warnings.some((w) => w.includes("preferred price"))).toBe(true);
  });

  it("counts private equity as 0 when no common share value is given", () => {
    const o = offer({
      grants: [{ kind: "rsu", company: "private", shares: letter(1000), preferredPrice: letter(50), vesting: {} }],
    });
    const r = offerFourYears(o, flat);
    expect(r.scenarios["no-growth"].totals.privateEquity).toBe(0);
    expect(r.warnings.some((w) => w.includes("counts as 0"))).toBe(true);
  });
});

describe("offer share price against the market price", () => {
  it("warns when the offer's price is above the market price on the offer day and values at market", () => {
    const o = offer({
      grants: [
        {
          kind: "rsu",
          company: "public",
          shares: letter(1000),
          offerPrice: letter(120),
          marketPrice: looked(100, "2026-11-02"),
          offerDate: "2026-11-02",
          vesting: {},
        },
      ],
    });
    const r = offerFourYears(o, flat);
    const w = r.warnings.find((x) => x.includes("above the market price"));
    expect(w).toBeDefined();
    expect(w).toContain("20% above");
    expect(w).toContain("At the offer's price the grant is 120,000; at market it is 100,000");
    expect(grantRow(r).total).toBe(100_000);
  });

  it("warns when the market price is not for the offer day", () => {
    const o = offer({
      grants: [
        { kind: "rsu", company: "public", shares: letter(10), offerPrice: letter(100), marketPrice: looked(100, "2026-10-01"), offerDate: "2026-11-02", vesting: {} },
      ],
    });
    expect(offerFourYears(o, flat).warnings.some((w) => w.includes("not the offer day"))).toBe(true);
  });

  it("does not warn within the rounding tolerance", () => {
    const o = offer({
      grants: [{ kind: "rsu", company: "public", shares: letter(10), offerPrice: letter(100.2), marketPrice: looked(100, "2026-11-02"), vesting: {} }],
    });
    expect(offerFourYears(o, flat).warnings).toEqual([]);
  });

  it("warns when no market price was looked up", () => {
    const o = offer({ grants: [{ kind: "rsu", company: "public", shares: letter(10), offerPrice: letter(100), vesting: {} }] });
    expect(offerFourYears(o, flat).warnings.some((w) => w.includes("no market price looked up"))).toBe(true);
  });
});

describe("labels, scenarios and the one formula", () => {
  it("refuses a looked-up number with no source or date", () => {
    expect(OfferSchema.safeParse({ label: "x", startDate: "2027-01-04", base: { value: 1, source: "looked-up" } }).success).toBe(false);
  });

  it("counts a refresh grant only when it is in writing", () => {
    const refresh = (inWriting?: boolean) => ({
      kind: "rsu" as const,
      company: "public" as const,
      shares: letter(100),
      marketPrice: looked(10, "2026-12-01"),
      vesting: {},
      refresh: true,
      inWriting,
    });
    const spoken = offerFourYears(offer({ grants: [refresh()] }), flat);
    expect(spoken.excluded).toEqual([{ grant: "public RSU grant 1", reason: "refresh grant not in writing" }]);
    expect(spoken.scenarios["no-growth"].totals.publicEquity).toBe(0);
    const written = offerFourYears(offer({ grants: [refresh(true)] }), flat);
    expect(written.scenarios["no-growth"].totals.publicEquity).toBe(1_000);
  });

  it("runs no-growth, expected growth and equity-zero, and lists the assumptions", () => {
    const o = offer({
      bonusTarget: letter(10_000),
      bonusGuaranteed: [{ year: 1, amount: letter(10_000) }],
      grants: [{ kind: "rsu", company: "public", shares: letter(480), marketPrice: looked(100, "2026-12-01"), vesting: {} }],
      growth: { baseRaisePct: { value: 3, source: "estimate" }, sharePriceGrowthPct: { value: 10, source: "estimate" } },
    });
    const r = offerFourYears(o);
    expect(r.scenarios["no-growth"].rows.find((x) => x.key === "base")!.years).toEqual([100_000, 100_000, 100_000, 100_000]);
    expect(r.scenarios["expected"].rows.find((x) => x.key === "base")!.years).toEqual([100_000, 103_000, 106_090, 109_272.7]);
    expect(r.scenarios["no-growth"].rows.find((x) => x.key === "bonus-target")!.years).toEqual([0, 10_000, 10_000, 10_000]);
    expect(r.scenarios["no-growth"].totals.publicEquity).toBe(48_000);
    expect(r.scenarios["expected"].totals.publicEquity).toBeGreaterThan(48_000);
    expect(r.scenarios["equity-zero"].totals.publicEquity).toBe(0);
    expect(r.scenarios["equity-zero"].totals.cash).toBe(r.scenarios["no-growth"].totals.cash);
    expect(r.assumptions.map((a) => a.name)).toEqual([
      "yearly raise of base, % (expected case)",
      "public RSU grant 1: share price today",
      "yearly share price growth, % (expected case)",
    ]);
    for (const s of Object.values(r.scenarios)) {
      for (const row of s.rows) if (row.total !== 0) expect(row.sources.length).toBeGreaterThan(0);
    }
  });

  it("totals every offer the same way and ranks them", () => {
    const a = offer({ label: "Alpha Example", base: letter(150_000) });
    const b = offer({
      label: "Beta Example",
      base: letter(130_000),
      grants: [{ kind: "rsu", company: "public", shares: letter(2000), marketPrice: looked(50, "2026-12-01"), vesting: {} }],
    });
    const c = compareOffers([a, b], flat);
    expect(c.formula).toContain("Each year =");
    expect(c.ranking["no-growth"].map((x) => x.label)).toEqual(["Beta Example", "Alpha Example"]);
    expect(c.ranking["equity-zero"].map((x) => x.label)).toEqual(["Alpha Example", "Beta Example"]);
    expect(() => compareOffers([a])).toThrow(/two offers/);
  });
});

describe("reading an offer letter", () => {
  const LETTER = `Dear Candidate,

We are pleased to offer you the position of Staff Engineer at Examplar Robotics. Your start date will be March 1, 2027.

Your annual base salary will be $180,000, paid semi-monthly. You will be eligible for a target annual bonus of 15% of your base salary.

You will receive a signing bonus of $20,000 payable in your first year and $10,000 in your second year.

You will be granted 2,000 restricted stock units, based on a price of $95.50 per share. The RSUs vest over four years with a one-year cliff, then quarterly.

You may be eligible for annual refresh grants. Outside employment requires prior written approval.`;

  it("pulls the numbers and labels each one from the letter", () => {
    const d = readOfferLetter(LETTER);
    expect(d.offer.base).toEqual({ value: 180_000, source: "letter" });
    expect(d.offer.startDate).toBe("2027-03-01");
    expect(d.offer.bonusTarget).toEqual({ value: 27_000, source: "letter", note: "15% of base" });
    expect(d.offer.signOn?.map((s) => s.amount.value)).toEqual([20_000, 10_000]);
    expect(d.offer.grants).toHaveLength(1);
    const g = d.offer.grants![0]!;
    expect(g.kind).toBe("rsu");
    expect(g.shares).toEqual({ value: 2000, source: "letter" });
    expect(g.offerPrice).toEqual({ value: 95.5, source: "letter" });
    expect(g.vesting).toEqual({ totalMonths: 48, cliffMonths: 12, everyMonths: 3 });
    expect(d.offer.sideWork).toBe("ask");
    expect(d.notes.some((n) => n.startsWith("refresh grant mentioned"))).toBe(true);
    expect(d.missing).toContain("grants[0].marketPrice (look up the price on the offer day)");
    expect(d.found.find((f) => f.field === "base")?.excerpt).toContain("$180,000");
  });

  it("reads options with a strike price at a private company", () => {
    const d = readOfferLetter(
      "You will be granted options to purchase 10,000 shares at an exercise price of $1.25 per share. The Company is privately held. The options vest over four years with a one-year cliff, monthly thereafter.",
    );
    const g = d.offer.grants![0]!;
    expect(g.kind).toBe("option");
    expect(g.company).toBe("private");
    expect(g.strikePrice).toEqual({ value: 1.25, source: "letter" });
    expect(d.missing).toContain("grants[0].commonPrice (estimate of a common share's value)");
  });

  it("does not throw on text with no numbers", () => {
    const d = readOfferLetter("Hello.");
    expect(d.missing).toEqual(["base", "startDate", "label"]);
  });
});

describe("look-back at real prices", () => {
  it("values each vest at the price on its date and lists missing prices", () => {
    const o = offer({
      startDate: "2022-01-03",
      grants: [{ kind: "rsu", company: "public", label: "Initial RSU", shares: letter(1200), vesting: { everyMonths: 12 } }],
    });
    const lb = lookBackOffer(
      o,
      [
        { grant: "Initial RSU", date: "2023-01-03", price: looked(40, "2023-01-03") },
        { grant: 0, date: "2024-01-02", price: looked(60, "2024-01-02") },
        { grant: 0, date: "2025-01-03", price: looked(30, "2025-01-03") },
      ],
      "2026-06-30",
    );
    expect(lb.vests.map((v) => [v.date, v.price])).toEqual([
      ["2023-01-03", 40],
      ["2024-01-03", 60],
      ["2025-01-03", 30],
      ["2026-01-03", 30],
    ]);
    expect(lb.years).toEqual([12_000, 18_000, 9_000, 9_000]);
    expect(lb.warnings.some((w) => w.includes("2026-01-03 vest is from 2025-01-03"))).toBe(true);

    const none = lookBackOffer(o, [], "2026-06-30");
    expect(none.missingPrices).toHaveLength(4);
    expect(none.total).toBe(0);
  });
});

describe("review regressions", () => {
  it("does not let an option's exercise price pass as the offer's share price", () => {
    const d = readOfferLetter("You will be granted options to purchase 10,000 shares at an exercise price of $2.50 per share.");
    const g = d.offer.grants![0]!;
    expect(g.strikePrice).toEqual({ value: 2.5, source: "letter" });
    expect(g.offerPrice).toBeUndefined();
  });

  it("reads a sign-on whose installments are dated by start date and anniversary", () => {
    const d = readOfferLetter(
      "You will receive a $30,000 sign-on bonus, payable in two installments: $15,000 within 30 days of your start date and $15,000 on your first anniversary.",
    );
    expect(d.offer.signOn?.map((p) => [p.year, p.amount.value])).toEqual([
      [1, 15_000],
      [2, 15_000],
    ]);
  });

  it("does not record a target bonus that is not guaranteed as guaranteed", () => {
    const d = readOfferLetter("Your target bonus is $20,000, which is not guaranteed.");
    expect(d.offer.bonusGuaranteed).toBeUndefined();
    expect(d.offer.bonusTarget).toEqual({ value: 20_000, source: "letter" });
  });

  it("reads amounts by their unit and skips a per-period base", () => {
    expect(readOfferLetter("Your base salary will be $150,000 kept under annual review.").offer.base?.value).toBe(150_000);
    expect(readOfferLetter("Your base pay will be $7,500 semi-monthly ($180,000 annualized).").offer.base?.value).toBe(180_000);
    const g = readOfferLetter("You will receive RSUs valued at $1.2 million at a price of $100 per share.").offer.grants![0]!;
    expect(g.shares.value).toBe(12_000);
  });

  it("buckets vests by date when vesting starts mid-month, and warns about those after year 4", () => {
    const o = offer({
      startDate: "2026-03-01",
      grants: [
        {
          kind: "rsu",
          company: "public",
          shares: letter(4),
          marketPrice: looked(12_000, "2026-03-01"),
          vestStart: "2026-03-20",
          vesting: { everyMonths: 12, cliffMonths: 0 },
        },
      ],
    });
    const r = offerFourYears(o, flat);
    expect(grantRow(r).years).toEqual([0, 12_000, 12_000, 12_000]);
    expect(r.warnings.some((w) => w.includes("25% of the grant vests after year 4"))).toBe(true);
    expect(monthsBetween("2026-01-31", "2026-02-28")).toBe(1);
  });

  it("says when a public grant has neither a market nor an offer price", () => {
    const r = offerFourYears(offer({ grants: [{ kind: "rsu", company: "public", shares: letter(10), vesting: {} }] }), flat);
    expect(r.warnings.join(" ")).toContain("no market price and no offer price");
  });

  it("look-back says when vests after year 4 are left out of the total", () => {
    const o = offer({
      startDate: "2020-01-06",
      grants: [{ kind: "rsu", company: "public", shares: letter(5), vesting: { totalMonths: 60, everyMonths: 12 } }],
    });
    const lb = lookBackOffer(o, [{ grant: 0, date: "2021-01-06", price: looked(10_000, "2021-01-06") }], "2025-02-01");
    expect(lb.vests).toHaveLength(5);
    expect(lb.total).toBe(40_000);
    expect(lb.warnings.join(" ")).toContain("after year 4");
  });

  it("a draft or correction fills in no defaults", () => {
    expect(OfferDraftSchema.parse({ label: "Renamed" })).toEqual({ label: "Renamed" });
  });

  it("keeps a guaranteed bonus when another clause of the sentence says not guaranteed", () => {
    const year1 = (text: string) => readOfferLetter(text).offer.bonusGuaranteed?.map((b) => [b.year, b.amount.value]);
    expect(year1("This letter is no guarantee of continued employment, but your first-year bonus of $25,000 is guaranteed.")).toEqual([[1, 25_000]]);
    expect(year1("Your bonus of $25,000 is guaranteed for your first year and is not guaranteed after that.")).toEqual([[1, 25_000]]);
  });

  it("reads an option's purchase price as its strike, and more per-period wording", () => {
    const g = readOfferLetter("You will be granted options to purchase 10,000 shares at a purchase price of $2.50 per share.").offer.grants![0]!;
    expect(g.strikePrice).toEqual({ value: 2.5, source: "letter" });
    expect(g.offerPrice).toBeUndefined();
    expect(readOfferLetter("Your base salary is $150,000 mm.").offer.base?.value).toBe(150_000);
    expect(readOfferLetter("Your base pay will be $85 an hour.").offer.base).toBeUndefined();
    expect(readOfferLetter("Your base pay will be $7,500 per semi-monthly pay period ($180,000 annualized).").offer.base?.value).toBe(180_000);
    const d = readOfferLetter("Your sign-on bonus is $20,000 on your start date and $10,000 after your first year.");
    expect(d.offer.signOn?.map((p) => [p.year, p.amount.value])).toEqual([
      [1, 20_000],
      [2, 10_000],
    ]);
  });
});

describe("small findings (#751)", () => {
  it("reads a huge paste at once, and only up to the limit", () => {
    const started = Date.now();
    expect(readOfferLetter("1".repeat(60_000)).offer).toEqual({});
    expect(readOfferLetter(`Your base salary will be $${"1".repeat(60_000)}.`).found).toHaveLength(1);
    // A 60,000-character run of digits and commas is not a share count.
    expect(readOfferLetter("RSUs ".repeat(30_000) + "1,".repeat(30_000) + " RSUs").offer.grants).toBeUndefined();
    const long = readOfferLetter(`${"x".repeat(MAX_LETTER_LENGTH)} Your base salary will be $150,000.`);
    expect(long.offer.base).toBeUndefined();
    expect(long.notes.join(" ")).toMatch(/only the first 100000 were read/);
    expect(Date.now() - started).toBeLessThan(2_000);
    // A figure in an ordinary letter still reads the same.
    expect(readOfferLetter("You will be granted 12,500 RSUs.").offer.grants?.[0]?.shares.value).toBe(12_500);
  });

  it("never creates the offers table on a read", () => {
    const db = openIsolatedDb();
    const hasTable = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_offers'").get();
    expect(listOffers({ db })).toEqual([]);
    expect(getOffer("none", { db })).toBeNull();
    expect(deleteOffer("none", { db })).toBe(false);
    expect(hasTable()).toBe(false);
    const saved = saveOfferDraft({ origin: "typed", offer: { label: "Example Co" } }, { db });
    expect(listOffers({ db }).map((o) => o.id)).toEqual([saved.id]);
    db.close();
  });
});
