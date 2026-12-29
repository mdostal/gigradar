// Refer-out MCP tools (#659): mark → match → ask the employer → both yeses → introduce.
// Every person, company and figure here is invented.
import { describe, expect, it } from "vitest";
import { recordScan } from "../../lib/store/index.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const DESCRIPTION = "Lead the analytics team and build the warehouse. ".repeat(10) + "Python and dbt required.";

describe("refer-out tools", () => {
  it("matches a passed gig to a person and shares nobody before both yeses", async () => {
    recordScan([
      {
        sourceId: "board",
        gigs: [
          makeGig({ sourceId: "board", externalId: "r1", title: "Fractional Data Lead", company: "Sample Analytics", description: DESCRIPTION, rate: { min: 150, max: 170, unit: "hour" }, employmentType: "fractional" }),
        ],
      },
    ]);

    expect(expectToolError(await callTool("save_referral_person", { person: { name: "Casey Invented", skills: ["Python"], workTypes: ["fractional"] } }))).toMatch(/consent/);
    const casey = parseJsonResult(
      await callTool("save_referral_person", {
        person: { name: "Casey Invented", skills: ["Python", "dbt"], workTypes: ["fractional"], rate: { min: 140, unit: "hour" }, consent: { at: "2026-12-01", how: "said yes by email" } },
      }),
    ) as { id: number };

    parseJsonResult(await callTool("mark_refer_out", { gigKey: "board:r1", reason: "passed" }));
    const list = parseJsonResult(await callTool("list_refer_out", {})) as {
      gigs: { gigKey: string; matches: { name: string; reasons: string[]; shareBlockers: string[] }[] }[];
    };
    expect(list.gigs[0]!.matches[0]).toMatchObject({ name: "Casey Invented" });
    expect(list.gigs[0]!.matches[0]!.reasons).toHaveLength(5);
    expect(list.gigs[0]!.matches[0]!.shareBlockers).toHaveLength(2);

    const shared = parseJsonResult(await callTool("get_shared_refer_out_list", {}));
    expect(JSON.stringify(shared)).not.toContain("Casey");

    const draft = parseJsonResult(await callTool("draft_referral_inquiry", { gigKey: "board:r1" })) as { draft: string; status: string };
    expect(draft.status).toBe("draft");
    expect(draft.draft).not.toContain("Casey");
    expect(expectToolError(await callTool("record_referral_inquiry_sent", { gigKey: "board:r1" }))).toMatch(/not approved/);
    await callTool("approve_referral_inquiry", { gigKey: "board:r1" });
    await callTool("record_referral_inquiry_sent", { gigKey: "board:r1", sentAt: "2026-12-05" });
    await callTool("record_referral_reply", { gigKey: "board:r1", answer: "accepts", terms: "flat fee on hire", agreed: true });

    expect(expectToolError(await callTool("get_introduction_packet", { gigKey: "board:r1", personId: casey.id }))).toMatch(/not said yes to this role/);
    expect(expectToolError(await callTool("record_referral_role_consent", { gigKey: "board:r1", personId: casey.id, said: "yes" }))).toMatch(/how/);
    await callTool("record_referral_role_consent", { gigKey: "board:r1", personId: casey.id, said: "yes", at: "2026-12-06", how: "replied yes" });
    expect(parseJsonResult(await callTool("get_introduction_packet", { gigKey: "board:r1", personId: casey.id }))).toMatchObject({ name: "Casey Invented" });

    await callTool("record_referral_introduction", { gigKey: "board:r1", personId: casey.id, introducedAt: "2026-12-07" });
    const updated = parseJsonResult(
      await callTool("update_referral_outcome", { gigKey: "board:r1", personId: casey.id, outcome: "interviewing", feeAmount: 5000, feeCurrency: "EUR", feeStatus: "agreed" }),
    );
    expect(updated).toMatchObject({ introducedAt: "2026-12-07", outcome: "interviewing", feeAmount: 5000, feeStatus: "agreed" });

    expect(parseJsonResult(await callTool("remove_referral_person", { id: casey.id }))).toEqual({ id: casey.id, removed: true });
    expect(parseJsonResult(await callTool("list_referral_people", {}))).toEqual({ people: [] });
  });
});
