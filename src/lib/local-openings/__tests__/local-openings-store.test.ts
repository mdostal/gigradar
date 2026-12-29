// PANT-3982: the "check this" list, Gig.howToApply in the gigs store, and the
// owner-tab import end to end (parse -> gate -> store). Invented fixtures, a
// temp database, no network.
import { describe, expect, it } from "vitest";
import "../../sources/local-openings.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { getGig, listGigs, recordScan } from "../../store/gigs.js";
import { dismissLocalLead, listLocalLeads, recordLocalLeads } from "../../store/local-leads.js";
import type { Config, Gig } from "../../types.js";
import type { LocalLead } from "../job-posting.js";
import { importOwnerTabPage } from "../owner-tab.js";
import { DINER_HTML, DINER_URL, HOME, TUTORING_HTML, TUTORING_URL } from "./fixtures.js";

const { db } = useTempDb("local-openings");

const lead = (title: string, reason = "no page of its own"): LocalLead => ({
  key: `k-${title}`, title, company: "Tallowbrook Diner", pageUrl: DINER_URL, reason, adapter: "employer-page", category: "hospitality", address: null,
});

describe("local leads store", () => {
  it("records each lead once, keeps a dismissed lead dismissed when it is seen again", () => {
    expect(recordLocalLeads([lead("Dishwasher"), lead("Busser")], { db: db(), now: "2026-12-28T10:00:00Z" })).toEqual({ added: 2, seenAgain: 0 });
    const [first] = listLocalLeads({ db: db() }).filter((l) => l.title === "Dishwasher");
    expect(first).toMatchObject({ title: "Dishwasher", pageUrl: DINER_URL, state: "open", firstSeen: "2026-12-28T10:00:00Z" });

    expect(dismissLocalLead(first!.id, { db: db() })).toBe(true);
    expect(dismissLocalLead(99_999, { db: db() })).toBe(false);
    expect(recordLocalLeads([lead("Dishwasher", "seen again")], { db: db(), now: "2026-12-29T10:00:00Z" })).toEqual({ added: 0, seenAgain: 1 });

    expect(listLocalLeads({ db: db() }).map((l) => l.title)).toEqual(["Busser"]);
    expect(listLocalLeads({ db: db(), includeDismissed: true }).find((l) => l.title === "Dishwasher"))
      .toMatchObject({ state: "dismissed", lastSeen: "2026-12-29T10:00:00Z", reason: "seen again" });
  });
});

describe("Gig.howToApply in the gigs store", () => {
  it("round-trips the actions and stores nothing for a gig without them", () => {
    const withActions: Gig = {
      sourceId: "local-openings", externalId: "a1", title: "Line Cook", url: "https://careers.tallowbrook-diner.example/jobs/line-cook",
      howToApply: [
        { kind: "apply-online", url: "https://careers.tallowbrook-diner.example/jobs/line-cook" },
        { kind: "walk-in", address: "14 Mill Street, Brookmere", mapUrl: "https://www.openstreetmap.org/search?query=14", askFor: "the general manager", why: "the listing invites applying in person", offPeak: { window: "Tue–Thu, 2–4 pm", estimate: true, basis: "Estimate: rule of thumb. Not measured for this business." } },
      ],
    };
    const without: Gig = { sourceId: "local-openings", externalId: "a2", title: "Server", url: "https://careers.tallowbrook-diner.example/jobs/server" };
    recordScan([{ sourceId: "local-openings", isFullScan: false, gigs: [withActions, without] }], { db: db() });
    expect(getGig("local-openings:a1", { db: db() })?.howToApply).toEqual(withActions.howToApply);
    expect(getGig("local-openings:a2", { db: db() })).not.toHaveProperty("howToApply");

    // A rescan that drops an action drops it from the store too.
    recordScan([{ sourceId: "local-openings", isFullScan: false, gigs: [{ ...withActions, howToApply: withActions.howToApply!.slice(0, 1) }] }], { db: db() });
    expect(getGig("local-openings:a1", { db: db() })?.howToApply).toEqual(withActions.howToApply!.slice(0, 1));
  });
});

const config = (): Config => ({
  profile: { name: "Test User", roles: [], skills: [], timezone: "UTC", homeBase: HOME },
  groups: [{
    id: "local",
    label: "Local",
    needs: {
      engagementProfiles: [{ id: "hourly", label: "Hourly", types: ["contract", "fractional", "contract-to-hire", "full-time"], minRate: 0, highRate: 999, maxHours: 999, maxHoursAtHighRate: 999, rateUnit: "hour" }],
      freshStageOnly: false,
      remoteOnly: false,
      radiusMiles: 25,
    },
  }],
  sources: [],
} as unknown as Config);

describe("owner-tab import", () => {
  it("stores openings with a listing page as local-openings gigs and the rest as leads, making no request", async () => {
    const result = await importOwnerTabPage(config(), { url: DINER_URL, html: DINER_HTML, category: "hospitality", askFor: "the shift lead" }, { db: db() });
    expect(result).toMatchObject({ found: 2, checkThis: { added: 1, seenAgain: 0 } });
    expect(result.checkThis.reasons[0]).toMatch(/^Dishwasher: /);

    const gigs = listGigs({}, { db: db() }).filter((g) => g.sourceId === "local-openings");
    expect(gigs.map((g) => g.url).sort()).toEqual([
      "https://careers.tallowbrook-diner.example/jobs/line-cook",
      "https://careers.tallowbrook-diner.example/jobs/server",
    ]);
    const cook = gigs.find((g) => g.title === "Line Cook")!;
    expect(cook.howToApply?.find((a) => a.kind === "walk-in")).toMatchObject({ askFor: "the shift lead", address: "14 Mill Street, Brookmere, ZZ, 00012" });
    expect(listLocalLeads({ db: db() }).map((l) => [l.title, l.adapter])).toEqual([["Dishwasher", "owner-tab"]]);
  });

  it("turns a page with no posting data into a lead, and refuses a non-http url", async () => {
    const result = await importOwnerTabPage(config(), { url: TUTORING_URL, html: TUTORING_HTML }, { db: db() });
    expect(result).toMatchObject({ found: 0, passed: 0, checkThis: { added: 1 } });
    expect(listLocalLeads({ db: db() })[0]).toMatchObject({ pageUrl: TUTORING_URL, adapter: "owner-tab" });
    await expect(importOwnerTabPage(config(), { url: "file:///etc/passwd", html: DINER_HTML }, { db: db() })).rejects.toThrow(/http/);
  });
});
