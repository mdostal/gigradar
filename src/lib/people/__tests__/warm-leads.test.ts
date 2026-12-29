// Warm leads, service layer (#391): detecting leads for open applications,
// the questions for the owner, and relationship-calibrated outreach
// options. All names and companies are invented.
import { describe, expect, it } from "vitest";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import {
  getWarmLead, listPeople, recordApplication, recordNetworkConnection, recordScan, setRelationshipContext,
  setApplicationStage, updateWarmLeadPlan, upsertPerson,
} from "../../store/index.js";
import { approveWarmOutreach, chooseApproaches, detectWarmLeads, planWarmOutreach } from "../warm-leads.js";

const temp = useTempDb("people-warm-leads");
const NO_MEMORY = { config: null };

function seed(): string {
  const db = temp.db();
  recordScan([{ sourceId: "board", gigs: [
    { sourceId: "board", externalId: "1", title: "Fractional CTO", company: "Northwind", url: "https://jobs.example.test/1" },
    { sourceId: "board", externalId: "2", title: "Staff Engineer", company: "Contoso", url: "https://jobs.example.test/2" },
  ] }], { db, now: at(0) });
  recordApplication({ gigKey: "board:1", channel: "manual", submittedAt: at(1), resumeUsed: null, answersUsed: null, confirmation: null }, { db });
  recordApplication({ gigKey: "board:2", channel: "manual", submittedAt: at(1), resumeUsed: null, answersUsed: null, confirmation: null }, { db });
  setApplicationStage("board:2", "rejected", { source: "manual", at: at(5) }, { db });
  return "board:1";
}

describe("detectWarmLeads", () => {
  it("finds the hiring team and connections at the company for open applications only, once", () => {
    const gigKey = seed();
    const opts = { db: temp.db() };
    upsertPerson({ name: "Priya Raman", role: "Recruiter", applications: [{ gigKey, relation: "recruiter" }] }, opts);
    upsertPerson({ name: "Sam Ortiz", applications: [{ gigKey, relation: "contact" }] }, opts);
    recordNetworkConnection({ name: "Ada Quill", company: { name: "Northwind" }, degree: 1, source: "linkedin" }, opts);
    recordNetworkConnection({ name: "Lee Park", company: { name: "Contoso" }, degree: 1, source: "linkedin" }, opts);
    upsertPerson({ name: "Noor Venn", company: { name: "Northwind" } }, opts);

    const [found, ...rest] = detectWarmLeads({}, opts);
    expect(rest).toHaveLength(0);
    expect(found).toMatchObject({ gigKey, application: { title: "Fractional CTO", company: "Northwind" } });
    expect(found!.leads.map((l) => [l.personName, l.relation, l.status]).sort()).toEqual([
      ["Ada Quill", "connection", "needs-context"],
      ["Priya Raman", "recruiter", "needs-context"],
    ]);
    expect(found!.leads[0]!.questions.filter((q) => q.required).map((q) => q.field)).toEqual(["howKnown", "warmthTier"]);
    expect(detectWarmLeads({}, opts)[0]!.leads.map((l) => l.id).sort()).toEqual(found!.leads.map((l) => l.id).sort());
    expect(listPeople({}, opts)).toHaveLength(5);
  });
});

describe("planWarmOutreach", () => {
  it("asks the owner first, then offers options calibrated to the relationship", async () => {
    const gigKey = seed();
    const opts = { db: temp.db() };
    const { person } = recordNetworkConnection({ name: "Ada Quill", company: { name: "Northwind" }, degree: 1, source: "linkedin" }, opts);
    const lead = detectWarmLeads({ gigKeys: [gigKey] }, opts)[0]!.leads[0]!;

    const before = await planWarmOutreach(lead.id, { ...opts, ...NO_MEMORY });
    expect(before).toMatchObject({ ready: false, options: [] });
    expect(before.lead.questions.map((q) => q.field)).toEqual(["howKnown", "warmthTier", "sharedContext", "desiredOutcome"]);
    expect(before.approvalRequired).toMatch(/Nothing has been sent/);

    setRelationshipContext(person.id, { howKnown: "Worked together at Lumen", warmthTier: "close", sharedContext: "the Lumen platform rewrite" }, opts);
    const plan = await planWarmOutreach(lead.id, { ...opts, ...NO_MEMORY });
    expect(plan.ready).toBe(true);
    expect(plan.options.map((o) => o.approach)).toEqual(["referral-ask", "soft-reconnect"]);
    for (const [approach, outcome] of [
      ["referral-ask", "referring me to the hiring team"],
      ["soft-reconnect", "hear what you're working on"],
      ["recruiter-ping", "identify the team's first priority"],
      ["second-degree-connect", "stay in touch about opportunities"],
    ] as const) {
      updateWarmLeadPlan(lead.id, { approach }, opts);
      const [option] = (await planWarmOutreach(lead.id, { ...opts, ...NO_MEMORY })).options;
      expect(option!.approach).toBe(approach);
      expect(option!.draft.match(/\?/g)).toHaveLength(1);
      expect(option!.draft.endsWith("?")).toBe(true);
      expect(option!.draft).toContain(outcome);
    }
    updateWarmLeadPlan(lead.id, { approach: null }, opts);
    const [referral] = plan.options;
    expect(referral!.draft).toContain("Hi Ada");
    expect(referral!.draft).toContain("the Fractional CTO role at Northwind");
    expect(referral!.draft).toContain("[[personal line, in your words: the Lumen platform rewrite]]");

    expect(() => approveWarmOutreach(lead.id, { message: referral!.draft, approach: "referral-ask", channel: "linkedin-message", ownerApproved: true }, opts)).toThrow(/placeholder/);
    expect(referral!.warnings).toContain("unfilled placeholder");
    expect(() => approveWarmOutreach(lead.id, { message: "Hi â€” Ada", approach: "referral-ask", channel: "email", ownerApproved: true }, opts)).toThrow(/mojibake/);
    const message = referral!.draft.replace(/\[\[[^\]]*\]\]/, "Still think about the Lumen rewrite often.");
    expect(approveWarmOutreach(lead.id, { message, approach: "referral-ask", channel: "linkedin-message", ownerApproved: true }, opts)).toMatchObject({ status: "approved" });
    expect(getWarmLead(lead.id, opts)?.sentAt).toBeNull();
  });
});

describe("chooseApproaches", () => {
  const relationship = (over: object) => ({ personId: 1, connectionDegree: 1, degreeSource: "owner", howKnown: "x", warmthTier: "warm", sharedContext: null, relationshipNotes: null, updatedAt: null, ...over }) as Parameters<typeof chooseApproaches>[1];
  const lead = (over: object = {}) => ({ relation: "connection", approach: null, desiredOutcome: null, ...over });

  it("matches the approach to the degree, warmth and role", () => {
    expect(chooseApproaches(lead(), relationship({ connectionDegree: 2, warmthTier: "never-met" })).map((p) => p.approach)).toEqual(["second-degree-connect"]);
    expect(chooseApproaches(lead({ relation: "recruiter" }), relationship({ warmthTier: "acquaintance" }))[0]!.approach).toBe("recruiter-ping");
    expect(chooseApproaches(lead(), relationship({ warmthTier: "dormant" })).map((p) => p.approach)).toEqual(["soft-reconnect", "referral-ask"]);
    expect(chooseApproaches(lead({ desiredOutcome: "Just reconnect" }), relationship({ warmthTier: "close" }))[0]!.approach).toBe("soft-reconnect");
    expect(chooseApproaches(lead({ approach: "recruiter-ping" }), relationship({}))[0]!.approach).toBe("recruiter-ping");
  });
});
