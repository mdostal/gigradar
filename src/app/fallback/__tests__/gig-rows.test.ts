import { describe, expect, it } from "vitest";
import type { StoredGig } from "@/lib/store";
import { FALLBACK_GIG_LIMIT, fallbackGigRows, howToApplyChips } from "../gig-rows";

function gig(n: number, over: Partial<StoredGig>): StoredGig {
  return {
    key: `src:${n}`, sourceId: "src", externalId: String(n), title: `Gig ${n}`, url: `https://example.test/${n}`,
    status: "new", tier: "green", ...over,
  } as StoredGig;
}

describe("fallbackGigRows", () => {
  it("keeps open green and yellow gigs, green first, in the incoming order within a tier", () => {
    const { rows, total } = fallbackGigRows([
      gig(1, { tier: "yellow" }),
      gig(2, { tier: "green" }),
      gig(3, { tier: "red" }),
      gig(4, { tier: "yellow", status: "applied" }),
      gig(5, { tier: "green", status: "archived" }),
      gig(6, { tier: "green", status: "ignored" }),
      gig(7, { tier: "green" }),
      gig(8, { tier: undefined }),
    ]);

    expect(rows.map((r) => r.key)).toEqual(["src:2", "src:7", "src:1", "src:4"]);
    expect(total).toBe(4);
  });

  it("caps the rows and still reports the full count", () => {
    const gigs = Array.from({ length: FALLBACK_GIG_LIMIT + 5 }, (_, i) => gig(i, {}));

    expect(fallbackGigRows(gigs).rows).toHaveLength(FALLBACK_GIG_LIMIT);
    expect(fallbackGigRows(gigs).total).toBe(FALLBACK_GIG_LIMIT + 5);
    expect(fallbackGigRows(gigs, 2).rows.map((r) => r.key)).toEqual(["src:0", "src:1"]);
  });

  it("returns only the fields the page renders", () => {
    const { rows } = fallbackGigRows([gig(1, { company: "Acme", description: "long text" } as Partial<StoredGig>)]);

    expect(rows[0]).toEqual({ key: "src:1", title: "Gig 1", company: "Acme", url: "https://example.test/1", sourceId: "src", status: "new", tier: "green" });
  });
});

describe("howToApplyChips (PANT-3982)", () => {
  it("returns nothing for a gig with no actions", () => {
    expect(howToApplyChips(undefined)).toEqual([]);
    expect(howToApplyChips([])).toEqual([]);
  });

  it("labels each action and carries its evidence in the title", () => {
    expect(
      howToApplyChips([
        { kind: "apply-online", url: "https://jobs.example.test/1" },
        { kind: "contact", channel: "phone", value: "+1 555 010 0199", publishedOn: "https://jobs.example.test" },
        { kind: "walk-in", address: "1 Main St, Town, ZZ", mapUrl: "https://www.openstreetmap.org/search?query=1", askFor: "the store manager", why: "Retail stores take walk-ins." },
      ]),
    ).toEqual([
      { label: "Apply online", title: "https://jobs.example.test/1" },
      { label: "Call", title: "the employer: +1 555 010 0199 (published on https://jobs.example.test)" },
      { label: "Walk in", title: "1 Main St, Town, ZZ; ask for the store manager; Retail stores take walk-ins." },
    ]);
  });
});
