// Offer comparison MCP tools (#725): letter → draft → owner confirms → compare.
// Every company, figure and letter here is invented.
import { describe, expect, it } from "vitest";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const LETTER = `We are pleased to offer you the role of Principal Engineer at Fictive Labs. Your start date will be 2027-02-01.
Your annual base salary will be $200,000. You will be granted 1,000 restricted stock units, based on a price of $120 per share. The RSUs vest over four years with a one-year cliff, then monthly.`;

describe("offer comparison tools", () => {
  it("reads a letter into a draft, refuses to compare drafts, and compares once the owner confirms", async () => {
    const read = parseJsonResult(await callTool("read_offer_letter", { text: LETTER, label: "Fictive Labs" })) as {
      id: string;
      missing: string[];
      found: { field: string }[];
    };
    expect(read.missing).toEqual(["grants[0].marketPrice (look up the price on the offer day)"]);
    expect(read.found.map((f) => f.field)).toContain("base");

    const typed = parseJsonResult(
      await callTool("save_offer", {
        offer: { label: "Imaginary Inc", startDate: "2027-02-01", base: { value: 230_000, source: "letter" } },
      }),
    ) as { id: string; confirmedAt: string | null };
    expect(typed.confirmedAt).toBeNull();

    expect(expectToolError(await callTool("get_offer_comparison", { ids: [read.id, typed.id] }))).toMatch(/draft/);
    // An offer compared with itself is refused (#751).
    expect(expectToolError(await callTool("get_offer_comparison", { ids: [typed.id, typed.id] }))).toMatch(/more than once/);

    // A draft missing what a comparison needs cannot be confirmed; it stays a draft.
    const empty = parseJsonResult(await callTool("read_offer_letter", { text: "Welcome aboard.", label: "Blank Co" })) as { id: string };
    expect(expectToolError(await callTool("confirm_offer", { id: empty.id }))).toMatch(/not complete yet \(startDate: .*base: /);
    // A looked-up number without its source and date is refused at the door.
    const bad = await callTool("confirm_offer", { id: read.id, corrections: { base: { value: 200_000, source: "looked-up" } } });
    expect(expectToolError(bad)).toMatch(/source/);
    await callTool("delete_offer", { id: empty.id });

    const draft = parseJsonResult(await callTool("list_offers", {})) as { offers: { id: string; offer: { grants: unknown[] } }[] };
    const grants = draft.offers.find((o) => o.id === read.id)!.offer.grants as Record<string, unknown>[];
    grants[0]!.marketPrice = { value: 100, source: "looked-up", lookedUpFrom: "test fixture quote", asOf: "2027-01-15" };
    grants[0]!.offerDate = "2027-01-15";
    parseJsonResult(await callTool("confirm_offer", { id: read.id, corrections: { grants } }));
    parseJsonResult(await callTool("confirm_offer", { id: typed.id }));

    const cmp = parseJsonResult(
      await callTool("get_offer_comparison", {
        baseRaisePct: { value: 0, source: "estimate" },
        sharePriceGrowthPct: { value: 0, source: "estimate" },
      }),
    ) as {
      ranking: Record<string, { label: string; total: number }[]>;
      offers: { label: string; warnings: string[] }[];
    };
    // 4 x 200,000 base + 1,000 RSUs at the market price of 100 (not the letter's 120).
    expect(cmp.ranking["no-growth"]).toEqual([
      { label: "Imaginary Inc", total: 920_000, privateEquity: 0 },
      { label: "Fictive Labs", total: 900_000, privateEquity: 0 },
    ]);
    expect(cmp.offers.find((o) => o.label === "Fictive Labs")!.warnings.join(" ")).toContain("above the market price");

    const lb = parseJsonResult(
      await callTool("get_offer_look_back", {
        id: read.id,
        prices: [{ grant: 0, date: "2028-02-01", price: { value: 80, source: "looked-up", lookedUpFrom: "test fixture quote", asOf: "2028-02-01" } }],
        asOf: "2028-02-28",
      }),
    ) as { total: number; vests: unknown[] };
    expect(lb.vests).toHaveLength(1);
    expect(lb.total).toBe(20_000);

    expect(parseJsonResult(await callTool("delete_offer", { id: typed.id }))).toEqual({ id: typed.id, deleted: true });
    const left = parseJsonResult(await callTool("list_offers", { confirmedOnly: true })) as { count: number };
    expect(left.count).toBe(1);
  });

  it("a correction replaces only the fields it names", async () => {
    const saved = parseJsonResult(
      await callTool("save_offer", {
        offer: {
          label: "Example Co",
          startDate: "2027-02-01",
          base: { value: 150_000, source: "letter" },
          signOn: [{ year: 1, amount: { value: 5_000, source: "letter" } }],
          sideWork: "allowed",
        },
      }),
    ) as { id: string };
    const confirmed = parseJsonResult(await callTool("confirm_offer", { id: saved.id, corrections: { label: "Example Co (renamed)" } })) as {
      label: string;
      offer: { signOn: unknown[]; sideWork: string };
    };
    expect(confirmed.label).toBe("Example Co (renamed)");
    expect(confirmed.offer.signOn).toHaveLength(1);
    expect(confirmed.offer.sideWork).toBe("allowed");
  });
});
