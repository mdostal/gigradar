// Warm leads (#391): relationship context, network connections without
// duplicate people, and the owner-approval guardrail on outreach. All
// names and companies are invented.
import { describe, expect, it } from "vitest";
import { recordApplication } from "../applications.js";
import { recordScan } from "../gigs.js";
import { listNetworkingOpportunities } from "../networking.js";
import {
  getRelationshipContext, linkedinProfileHandle, listInteractions, listPeople, recordNetworkConnection,
  setRelationshipContext, upsertPerson,
} from "../people.js";
import {
  approveWarmOutreach, getWarmLead, listWarmLeads, recordWarmLeadOutcome, recordWarmOutreachSent,
  updateWarmLeadPlan, upsertWarmLead,
} from "../warm-leads.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("warm-leads");

function seedApplication(): string {
  const db = temp.db();
  recordScan([{ sourceId: "example", gigs: [{ sourceId: "example", externalId: "1", title: "Fractional Architect", company: "Northwind", url: "https://example.test/1" }] }], { db, now: at(0) });
  recordApplication({ gigKey: "example:1", channel: "manual", submittedAt: at(2), resumeUsed: null, answersUsed: null, confirmation: null }, { db });
  return "example:1";
}

const APPROVAL = { message: "Hi Ada, it was great working together at Lumen. Would you refer me?", approach: "referral-ask" as const, channel: "linkedin-message", ownerApproved: true };

describe("relationship context", () => {
  it("is empty until the owner says something; null clears a field and omitted keeps it", () => {
    const opts = { db: temp.db() };
    const ada = upsertPerson({ name: "Ada Quill" }, opts);
    expect(getRelationshipContext(ada.id, opts)).toMatchObject({ howKnown: null, warmthTier: null, connectionDegree: null });
    setRelationshipContext(ada.id, { howKnown: "Worked together at Lumen", warmthTier: "warm", sharedContext: "Lumen platform team" }, { ...opts, now: at(1) });
    const updated = setRelationshipContext(ada.id, { sharedContext: null, connectionDegree: 1 }, { ...opts, now: at(2) });
    expect(updated).toMatchObject({ howKnown: "Worked together at Lumen", warmthTier: "warm", sharedContext: null, connectionDegree: 1, degreeSource: "owner", updatedAt: at(2) });
    expect(() => setRelationshipContext(9999, { howKnown: "x" }, opts)).toThrow(/no person/);
  });
});

describe("recordNetworkConnection", () => {
  it("never stores the same person twice and only moves the degree closer", () => {
    const opts = { db: temp.db() };
    expect(linkedinProfileHandle("https://www.LinkedIn.com/in/ada-quill/?trk=x")).toBe("linkedin.com/in/ada-quill");
    const first = recordNetworkConnection({ name: "Ada Quill", company: { name: "Northwind" }, profileUrl: "https://www.linkedin.com/in/ada-quill/", degree: 2, source: "linkedin" }, opts);
    expect(first).toMatchObject({ created: true, relationship: { connectionDegree: 2, degreeSource: "linkedin" } });
    setRelationshipContext(first.person.id, { howKnown: "Met at a meetup", warmthTier: "acquaintance" }, opts);

    const closer = recordNetworkConnection({ name: "Ada Quill", profileUrl: "linkedin.com/in/ada-quill", degree: 1, source: "linkedin" }, opts);
    expect(closer).toMatchObject({ created: false, person: { id: first.person.id }, relationship: { connectionDegree: 1, howKnown: "Met at a meetup" } });
    const farther = recordNetworkConnection({ name: "Ada Quill", company: { name: "Northwind" }, degree: 3, source: "board" }, opts);
    expect(farther).toMatchObject({ created: false, relationship: { connectionDegree: 1, warmthTier: "acquaintance" } });
    expect(listPeople({}, opts)).toHaveLength(1);
  });
});

describe("warm leads", () => {
  it("needs the owner's context before it is ready, and one lead per person and gig", () => {
    const gigKey = seedApplication();
    const opts = { db: temp.db() };
    const ada = upsertPerson({ name: "Ada Quill" }, opts);
    const lead = upsertWarmLead({ personId: ada.id, gigKey, relation: "connection", source: "detect" }, opts);
    expect(lead).toMatchObject({ created: true, status: "needs-context", personName: "Ada Quill" });
    expect(() => approveWarmOutreach(lead.id, APPROVAL, opts)).toThrow(/ask the owner how they know/);

    setRelationshipContext(ada.id, { howKnown: "Worked together at Lumen", warmthTier: "close" }, opts);
    expect(getWarmLead(lead.id, opts)?.status).toBe("ready");
    expect(upsertWarmLead({ personId: ada.id, gigKey, relation: "connection", source: "detect" }, opts)).toMatchObject({ created: false, id: lead.id });
    expect(listWarmLeads({ gigKey }, opts)).toHaveLength(1);
  });

  it("refuses to record a send without the owner's approval of that exact message", () => {
    const gigKey = seedApplication();
    const opts = { db: temp.db() };
    const ada = upsertPerson({ name: "Ada Quill" }, opts);
    setRelationshipContext(ada.id, { howKnown: "Worked together at Lumen", warmthTier: "close" }, opts);
    const lead = upsertWarmLead({ personId: ada.id, gigKey, relation: "connection", source: "detect" }, opts);

    expect(() => recordWarmOutreachSent(lead.id, {}, opts)).toThrow(/no owner approval/);
    expect(() => approveWarmOutreach(lead.id, { ...APPROVAL, ownerApproved: false }, opts)).toThrow(/only the owner can approve/);
    approveWarmOutreach(lead.id, APPROVAL, { ...opts, now: at(10) });
    expect(() => recordWarmOutreachSent(lead.id, { message: "Hi Ada, refer me?" }, opts)).toThrow(/differs/);

    // Changing the plan withdraws the approval.
    expect(updateWarmLeadPlan(lead.id, { desiredOutcome: "An intro to the hiring manager" }, opts)).toMatchObject({ status: "ready", approvedMessage: null });
    expect(() => recordWarmOutreachSent(lead.id, {}, opts)).toThrow(/no owner approval/);
    expect(listNetworkingOpportunities(opts)).toHaveLength(0);
  });

  it("records an approved send on the timeline and networking follow-ups, then the outcome", () => {
    const gigKey = seedApplication();
    const opts = { db: temp.db() };
    const ada = upsertPerson({ name: "Ada Quill" }, opts);
    setRelationshipContext(ada.id, { howKnown: "Worked together at Lumen", warmthTier: "close" }, opts);
    const lead = upsertWarmLead({ personId: ada.id, gigKey, relation: "connection", source: "detect" }, opts);
    approveWarmOutreach(lead.id, APPROVAL, { ...opts, now: at(10) });

    const sent = recordWarmOutreachSent(lead.id, { sentAt: at(20), message: APPROVAL.message }, opts);
    expect(sent).toMatchObject({ status: "sent", sentAt: at(20) });
    expect(recordWarmOutreachSent(lead.id, {}, opts)).toMatchObject({ status: "sent", sentAt: at(20) });
    const [opportunity] = listNetworkingOpportunities(opts);
    expect(opportunity).toMatchObject({ sourceRef: `warm-lead:${lead.id}`, gigKey, followUpAt: new Date(Date.parse(at(20)) + 5 * 86_400_000).toISOString() });
    expect(listInteractions({ personIds: [ada.id] }, opts)).toMatchObject([{ kind: "outbound-message", gigKey }]);
    expect(() => updateWarmLeadPlan(lead.id, { approach: "soft-reconnect" }, opts)).toThrow(/already sent/);

    expect(recordWarmLeadOutcome(lead.id, "referred", { summary: "Ada submitted a referral.", at: at(60) }, opts)).toMatchObject({ status: "referred" });
    expect(listNetworkingOpportunities(opts)[0]).toMatchObject({ outcome: "lead" });
    expect(listInteractions({ personIds: [ada.id], kinds: ["inbound-message"] }, opts)).toMatchObject([{ summary: "Ada submitted a referral.", companyId: null }]);
  });
});
