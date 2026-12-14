import { describe, expect, it } from "vitest";
import { getDb, closeDb } from "../db.js";
import {
  getFundingProfile,
  listFundingApplications,
  listFundingOpportunities,
  listFundingPrereqs,
  saveFundingProfile,
  startFundingApplication,
  suggestFundingOptions,
  updateFundingApplication,
  upsertFundingOpportunity,
  upsertFundingPrereq,
} from "../funding.js";

function memoryDb() {
  closeDb();
  return getDb({ path: ":memory:" });
}

describe("funding store & strategy evaluator", () => {
  it("stores business profile, opportunities, prerequisites, and computes ranked suggestions", () => {
    const db = memoryDb();

    expect(getFundingProfile({ db })).toBeNull();
    const profile = saveFundingProfile(
      {
        businessName: "Example Tech LLC",
        entityType: "LLC",
        state: "NE",
        city: "Omaha",
        headcount: 1,
        naicsCodes: ["541511", "541370"],
        tracks: [
          { id: "agtech-iot", name: "AgTech Vision & Edge IoT" },
          { id: "uav-ops", name: "Commercial UAV Ops" },
        ],
        availableMatchCash: 25000,
      },
      { db },
    );
    expect(profile.businessName).toBe("Example Tech LLC");
    expect(profile.tracks).toHaveLength(2);

    upsertFundingPrereq(
      { code: "e-verify", title: "E-Verify Enrollment", category: "registration", status: "ready" },
      { db },
    );
    upsertFundingPrereq(
      { code: "sam-uei", title: "SAM.gov UEI", category: "registration", status: "not-started" },
      { db },
    );
    expect(listFundingPrereqs({ db })).toHaveLength(2);

    upsertFundingOpportunity(
      {
        slug: "state-prototype-grant",
        title: "State Prototype Grant",
        agency: "State DED",
        jurisdiction: "state",
        region: "NE",
        kind: "grant",
        maxAmount: 150000,
        matchPct: 25,
        status: "open",
        deadlineAt: "2027-06-30",
        tracks: ["agtech-iot"],
        requiredPrereqs: ["e-verify"],
        oddsRating: "high",
        effortRating: "medium",
        stackingNotes: "Pair with CDFI Grant Bridge loan to front reimbursements.",
      },
      { db },
    );

    upsertFundingOpportunity(
      {
        slug: "federal-sbir-phase1",
        title: "Federal SBIR Phase I",
        agency: "NSF",
        jurisdiction: "federal",
        region: "US",
        kind: "grant",
        maxAmount: 305000,
        matchPct: 0,
        status: "open",
        deadlineAt: "2027-03-04",
        tracks: ["agtech-iot"],
        requiredPrereqs: ["sam-uei"],
        oddsRating: "med-low",
        effortRating: "high",
      },
      { db },
    );

    upsertFundingOpportunity(
      {
        slug: "cdfi-microloan",
        title: "SBA Microloan",
        agency: "Local CDFI",
        jurisdiction: "regional",
        region: "NE",
        kind: "loan",
        maxAmount: 50000,
        matchPct: 0,
        status: "rolling",
        tracks: ["uav-ops"],
        requiredPrereqs: [],
        oddsRating: "high",
        effortRating: "low-med",
        watchouts: "Verify NDAA-compliant drone hardware for federal bids.",
      },
      { db },
    );

    expect(listFundingOpportunities({}, { db })).toHaveLength(3);
    expect(listFundingOpportunities({ track: "uav-ops" }, { db })).toHaveLength(1);

    const nonDilutive = suggestFundingOptions({ goal: "non-dilutive" }, { db });
    expect(nonDilutive.profileConfigured).toBe(true);
    expect(nonDilutive.readyPrereqCount).toBe(1);
    expect(nonDilutive.recommendations[0]?.opportunity.slug).toBe("state-prototype-grant");
    expect(nonDilutive.recommendations[0]?.readinessPct).toBe(100);
    // 25% of $150k = $37,500 > $25,000 availableMatchCash -> warning surfaced
    expect(nonDilutive.recommendations[0]?.warnings.some((w) => w.includes("exceeds available match cash"))).toBe(true);

    const fastest = suggestFundingOptions({ goal: "fastest-cash" }, { db });
    expect(fastest.recommendations[0]?.opportunity.slug).toBe("cdfi-microloan");

    const sbirRec = nonDilutive.recommendations.find((r) => r.opportunity.slug === "federal-sbir-phase1");
    expect(sbirRec?.readinessPct).toBe(0);
    expect(sbirRec?.missingPrereqs[0]?.code).toBe("sam-uei");
  });

  it("tracks active funding applications with auto-checklist and linked advisor people", () => {
    const db = memoryDb();
    upsertFundingPrereq(
      { code: "amplifund", title: "Portal Account", category: "registration", status: "not-started" },
      { db },
    );
    upsertFundingOpportunity(
      {
        slug: "micro-credit",
        title: "Microenterprise Tax Credit",
        agency: "State DOR",
        jurisdiction: "state",
        region: "NE",
        kind: "tax-credit",
        maxAmount: 20000,
        status: "rolling",
        requiredPrereqs: ["amplifund"],
      },
      { db },
    );

    const app = startFundingApplication(
      {
        opportunitySlug: "micro-credit",
        stage: "partner-outreach",
        requestedAmount: 20000,
        nextAction: "Confirm remaining pool balance",
        followUpAt: "2026-12-16",
        people: [
          {
            name: "Program Officer",
            role: "Grant Coordinator",
            handles: [{ channel: "email", handle: "officer@example.gov" }],
          },
        ],
      },
      { db },
    );

    expect(app.opportunitySlug).toBe("micro-credit");
    expect(app.checklist).toEqual([{ label: "Portal Account (amplifund)", done: false }]);
    expect(app.people).toHaveLength(1);
    expect(app.people[0]?.role).toBe("Grant Coordinator");

    const updated = updateFundingApplication(
      app.id,
      {
        stage: "submitted",
        checklist: [{ label: "Portal Account (amplifund)", done: true }],
      },
      { db },
    );
    expect(updated.stage).toBe("submitted");
    expect(updated.submittedAt).toBeTruthy();
    expect(listFundingApplications({ stage: "submitted" }, { db })).toHaveLength(1);
  });
});
