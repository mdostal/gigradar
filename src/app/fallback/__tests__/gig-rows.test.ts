import { describe, expect, it } from "vitest";
import type { StoredGig } from "@/lib/store";
import { FALLBACK_GIG_LIMIT, fallbackGigRows } from "../gig-rows";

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
