// People and company memory, store layer (#301). All names, companies and
// addresses are invented.
import { describe, expect, it } from "vitest";
import type { Gig } from "../../types.js";
import {
  companiesForApplication,
  companyMemoryKey,
  companyRollup,
  deletePerson,
  findPersonByHandle,
  getCompany,
  getPerson,
  linkCompanyToApplication,
  listCompanyRollups,
  listInteractions,
  listPeople,
  recordApplication,
  recordApplicationEvent,
  recordInteraction,
  recordScan,
  setOutcome,
  upsertCompany,
  upsertPerson,
} from "../index.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("people");

function gig(externalId: string, company: string, title = "Staff Engineer"): Gig {
  return { sourceId: "board", externalId, title, company, url: `https://jobs.example.test/${externalId}` };
}

function seedApplication(externalId: string, company: string, minutes: number): string {
  const db = temp.db();
  recordScan([{ sourceId: "board", gigs: [gig(externalId, company)] }], { db, now: at(0) });
  const key = `board:${externalId}`;
  recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: at(minutes) }, { db });
  return key;
}

describe("schema", () => {
  it("creates its own tables on first use, in a database that never had them", () => {
    const db = temp.db();
    const before = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('people', 'companies', 'interactions')").all();
    expect(before).toEqual([]);

    upsertCompany({ name: "Northwind Robotics" }, { db });
    const after = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('people', 'companies', 'interactions', 'person_handles', 'person_applications', 'company_applications') ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(after.map((r) => r.name)).toEqual(["companies", "company_applications", "interactions", "people", "person_applications", "person_handles"]);
  });

  it("does not make gig_key a foreign key: a person can be tied to a posting no scan stored", () => {
    const db = temp.db();
    const person = upsertPerson({ name: "Priya Raman", applications: [{ gigKey: "elsewhere:999", relation: "recruiter" }] }, { db });
    expect(person.applications).toEqual([{ gigKey: "elsewhere:999", relation: "recruiter" }]);
  });
});

describe("companies", () => {
  it("treats spellings of one company as one, and different names as different", () => {
    expect(companyMemoryKey("The Northwind Robotics, Inc.")).toBe(companyMemoryKey("northwind robotics"));
    expect(companyMemoryKey("Northwind Robotics")).not.toBe(companyMemoryKey("Northwind Logistics"));

    const db = temp.db();
    const first = upsertCompany({ name: "Northwind Robotics Inc" }, { db, now: at(0) });
    const again = upsertCompany({ name: "northwind robotics", kind: "agency", domain: "Northwind.example" }, { db, now: at(5) });
    expect(again.id).toBe(first.id);
    expect(again).toMatchObject({ name: "Northwind Robotics Inc", kind: "agency", domain: "northwind.example", updatedAt: at(5) });
    // Omitted values are kept.
    expect(upsertCompany({ name: "Northwind Robotics" }, { db, now: at(9) })).toMatchObject({ kind: "agency", domain: "northwind.example", updatedAt: at(5) });
  });
});

describe("people", () => {
  it("stores name, role, company, handles and application links", () => {
    const db = temp.db();
    const person = upsertPerson(
      {
        name: "Priya Raman",
        role: "Technical Recruiter",
        company: { name: "Harbor Talent", kind: "agency" },
        handles: [{ channel: "Email", handle: " Priya@Harbor.example " }, { channel: "linkedin", handle: "in/priya-raman-test" }],
        applications: [{ gigKey: "board:1", relation: "recruiter" }],
      },
      { db, now: at(0) },
    );
    expect(person).toMatchObject({
      name: "Priya Raman",
      role: "Technical Recruiter",
      company: { name: "Harbor Talent", kind: "agency" },
      handles: [{ channel: "email", handle: "priya@harbor.example" }, { channel: "linkedin", handle: "in/priya-raman-test" }],
      applications: [{ gigKey: "board:1", relation: "recruiter" }],
      firstContact: null,
      lastContact: null,
    });
    expect(getPerson(person.id, { db })).toEqual(person);
    expect(findPersonByHandle({ channel: "email", handle: "PRIYA@harbor.example" }, { db })?.id).toBe(person.id);
    expect(listPeople({ gigKey: "board:1" }, { db }).map((p) => p.id)).toEqual([person.id]);
    expect(listPeople({ companyId: person.company!.id }, { db }).map((p) => p.id)).toEqual([person.id]);
  });

  it("finds the same person by a handle and merges what is new", () => {
    const db = temp.db();
    const first = upsertPerson({ name: "P. Raman", handles: [{ channel: "email", handle: "priya@harbor.example" }] }, { db, now: at(0) });
    const second = upsertPerson({ name: "Priya Raman", role: "Recruiter", handles: [{ channel: "email", handle: "priya@harbor.example" }, { channel: "phone", handle: "+1 555 0100" }] }, { db, now: at(1) });
    expect(second.id).toBe(first.id);
    expect(second).toMatchObject({ name: "Priya Raman", role: "Recruiter" });
    expect(second.handles).toHaveLength(2);
    // Omitted fields are kept.
    expect(upsertPerson({ id: first.id, applications: [{ gigKey: "board:2", relation: "contact" }] }, { db })).toMatchObject({ name: "Priya Raman", role: "Recruiter" });
  });

  it("keeps two people with one name apart when their companies differ", () => {
    const db = temp.db();
    const a = upsertPerson({ name: "Sam Okafor", company: { name: "Harbor Talent" } }, { db });
    const b = upsertPerson({ name: "Sam Okafor", company: { name: "Northwind Robotics" } }, { db });
    const again = upsertPerson({ name: "sam okafor", company: { name: "Harbor Talent Inc." } }, { db });
    expect(b.id).not.toBe(a.id);
    expect(again.id).toBe(a.id);
    // With two people of that name on record, a bare name matches neither.
    const bare = upsertPerson({ name: "Sam Okafor" }, { db });
    expect([a.id, b.id]).not.toContain(bare.id);
    // A lone bare-name record is matched by the bare name.
    expect(upsertPerson({ name: "Sam Okafor" }, { db }).id).toBe(bare.id);
  });

  it("refuses to move a handle from one person to another", () => {
    const db = temp.db();
    const a = upsertPerson({ name: "Priya Raman", handles: [{ channel: "email", handle: "priya@harbor.example" }] }, { db });
    const b = upsertPerson({ name: "Sam Okafor", handles: [{ channel: "email", handle: "sam@harbor.example" }] }, { db });
    expect(() => upsertPerson({ id: b.id, handles: [{ channel: "email", handle: "priya@harbor.example" }] }, { db })).toThrow(/already belongs to another person/);
    expect(getPerson(a.id, { db })!.handles).toHaveLength(1);
    expect(getPerson(b.id, { db })!.handles).toHaveLength(1);
  });

  it("needs a name for a new person and an existing id for an update", () => {
    const db = temp.db();
    expect(() => upsertPerson({ role: "Recruiter" }, { db })).toThrow(/needs a name/);
    expect(() => upsertPerson({ id: 4242, name: "Nobody" }, { db })).toThrow(/no person with id 4242/);
  });

  it("deleting a person keeps their interactions with the company", () => {
    const db = temp.db();
    const person = upsertPerson({ name: "Priya Raman", company: { name: "Harbor Talent" } }, { db });
    recordInteraction({ personId: person.id, companyId: person.company!.id, kind: "call-note", summary: "Intro call", source: "owner", occurredAt: at(0) }, { db });
    expect(deletePerson(person.id, { db })).toBe(true);
    expect(deletePerson(person.id, { db })).toBe(false);
    expect(listInteractions({ companyIds: [person.company!.id] }, { db })).toMatchObject([{ personId: null, summary: "Intro call" }]);
  });
});

describe("interactions", () => {
  it("records a dated interaction and moves first and last contact", () => {
    const db = temp.db();
    const person = upsertPerson({ name: "Priya Raman", company: { name: "Harbor Talent" } }, { db });
    const companyId = person.company!.id;
    recordInteraction({ personId: person.id, companyId, gigKey: "board:1", kind: "inbound-message", summary: "Asked for availability", source: "mail", occurredAt: at(60) }, { db });
    recordInteraction({ personId: person.id, companyId, kind: "interview", summary: "First round, system design", source: "owner", occurredAt: at(600) }, { db });
    recordInteraction({ personId: person.id, companyId, kind: "call-note", summary: "Earlier intro call", source: "owner", occurredAt: at(10) }, { db });
    // A fact is something learned, not a contact.
    recordInteraction({ personId: person.id, kind: "fact", summary: "Prefers email", source: "owner", occurredAt: at(9000) }, { db });

    expect(getPerson(person.id, { db })).toMatchObject({ firstContact: at(10), lastContact: at(600) });
    expect(getCompany({ id: companyId }, { db })).toMatchObject({ firstContact: at(10), lastContact: at(600) });
    expect(listInteractions({ personIds: [person.id] }, { db }).map((i) => i.summary)).toEqual(["Prefers email", "First round, system design", "Asked for availability", "Earlier intro call"]);
    expect(listInteractions({ gigKeys: ["board:1"] }, { db }).map((i) => i.summary)).toEqual(["Asked for availability"]);
    expect(listInteractions({ personIds: [] }, { db })).toEqual([]);
  });

  it("records the same interaction once", () => {
    const db = temp.db();
    const person = upsertPerson({ name: "Priya Raman" }, { db });
    const entry = { personId: person.id, kind: "fact" as const, summary: "Prefers email", source: "owner", occurredAt: at(0) };
    expect(recordInteraction(entry, { db }).created).toBe(true);
    expect(recordInteraction(entry, { db }).created).toBe(false);

    const imported = { personId: person.id, kind: "inbound-message" as const, summary: "Hello", source: "mail", occurredAt: at(1), externalRef: "mail:box:m1" };
    expect(recordInteraction(imported, { db }).created).toBe(true);
    expect(recordInteraction({ ...imported, summary: "Hello again" }, { db })).toMatchObject({ created: false, summary: "Hello" });
    expect(listInteractions({ personIds: [person.id] }, { db })).toHaveLength(2);
  });

  it("refuses an interaction attached to nothing, or without a summary or source", () => {
    const db = temp.db();
    expect(() => recordInteraction({ kind: "note", summary: "Loose", source: "owner" }, { db })).toThrow(/must be attached/);
    expect(() => recordInteraction({ gigKey: "board:1", kind: "note", summary: " ", source: "owner" }, { db })).toThrow(/needs a summary/);
    expect(() => recordInteraction({ gigKey: "board:1", kind: "note", summary: "Something", source: "" }, { db })).toThrow(/needs a source/);
    expect(() => recordInteraction({ gigKey: "board:1", kind: "note", summary: "Something", source: "owner", occurredAt: "not a date" }, { db })).toThrow(/is not a date/);
  });
});

describe("company rollups", () => {
  it("counts a tracker view without requiring a manually recorded interaction", () => {
    const db = temp.db();
    const company = upsertCompany({ name: "Northwind Robotics" }, { db });
    const key = seedApplication("viewed", company.name, 0);
    recordApplicationEvent(key, "viewed", { source: "tracker", at: at(10) }, { db });

    expect(companyRollup(company.id, { db })).toMatchObject({
      sent: 1,
      viewed: 1,
      replied: 0,
      lastOutcome: { outcome: "viewed", at: at(10), gigKey: key },
    });
  });

  it("counts sent, viewed, replied and rejected applications with the last outcome and its date", () => {
    const db = temp.db();
    const one = seedApplication("1", "Northwind Robotics, Inc.", 0);
    const two = seedApplication("2", "Northwind Robotics", 10);
    const three = seedApplication("3", "Northwind Robotics", 20);
    seedApplication("9", "Juniper Analytics", 30);
    const company = upsertCompany({ name: "Northwind Robotics" }, { db });

    recordInteraction({ gigKey: one, kind: "application-viewed", summary: "Marked viewed on the board", source: "board", occurredAt: at(100) }, { db });
    recordInteraction({ gigKey: one, kind: "inbound-message", outcome: "confirmation", summary: "Application confirmation received by mail", source: "mail", occurredAt: at(5) }, { db });
    recordInteraction({ gigKey: two, kind: "inbound-message", outcome: "replied", summary: "Asked for availability", source: "mail", occurredAt: at(200) }, { db });
    recordInteraction({ gigKey: two, kind: "interview", summary: "First round", source: "owner", occurredAt: at(300) }, { db });
    recordInteraction({ gigKey: three, kind: "inbound-message", outcome: "rejected", summary: "Rejection received by mail", source: "mail", occurredAt: at(400) }, { db });

    expect(companyRollup(company.id, { db })).toMatchObject({
      sent: 3,
      viewed: 1,
      replied: 2,
      rejected: 1,
      lastOutcome: { outcome: "rejected", at: at(400), gigKey: three },
      gigKeys: [three, two, one],
    });
  });

  it("counts a rejection the gig records even with no interaction for it", () => {
    const db = temp.db();
    const key = seedApplication("1", "Northwind Robotics", 0);
    setOutcome(key, "rejected", "Decline received", { db, at: at(20) });
    const company = upsertCompany({ name: "Northwind Robotics" }, { db });
    expect(companyRollup(company.id, { db })).toMatchObject({ sent: 1, rejected: 1, replied: 0, lastOutcome: { outcome: "rejected", at: at(20) } });
  });

  it("counts an agency's applications at other employers through its links and its people", () => {
    const db = temp.db();
    const viaLink = seedApplication("1", "Northwind Robotics", 0);
    const viaPerson = seedApplication("2", "Juniper Analytics", 10);
    const unrelated = seedApplication("3", "Cobalt Freight", 20);
    const agency = upsertCompany({ name: "Harbor Talent", kind: "agency" }, { db });
    linkCompanyToApplication(agency.id, viaLink, "agency", { db });
    upsertPerson({ name: "Priya Raman", company: { name: "Harbor Talent" }, applications: [{ gigKey: viaPerson, relation: "recruiter" }] }, { db });
    recordInteraction({ gigKey: viaLink, kind: "inbound-message", outcome: "rejected", summary: "Rejection received by mail", source: "mail", occurredAt: at(50) }, { db });
    recordInteraction({ gigKey: viaPerson, kind: "inbound-message", outcome: "rejected", summary: "Rejection received by mail", source: "mail", occurredAt: at(60) }, { db });

    const rollup = companyRollup(agency.id, { db })!;
    expect(rollup).toMatchObject({ sent: 2, rejected: 2, lastOutcome: { outcome: "rejected", at: at(60) } });
    expect(rollup.gigKeys).not.toContain(unrelated);
    expect(companiesForApplication(viaLink, { db }).map((c) => [c.name, c.relation])).toEqual([["Harbor Talent", "agency"]]);

    upsertCompany({ name: "Northwind Robotics" }, { db });
    expect(companiesForApplication(viaLink, { db }).map((c) => [c.name, c.relation])).toEqual([
      ["Harbor Talent", "agency"],
      ["Northwind Robotics", "employer"],
    ]);
    expect(listCompanyRollups({ db }).map((r) => [r.company.name, r.sent])).toEqual([
      ["Harbor Talent", 2],
      ["Northwind Robotics", 1],
    ]);
  });

  it("does not count a posting with no application on record", () => {
    const db = temp.db();
    recordScan([{ sourceId: "board", gigs: [gig("1", "Northwind Robotics")] }], { db, now: at(0) });
    const company = upsertCompany({ name: "Northwind Robotics" }, { db });
    recordInteraction({ companyId: company.id, gigKey: "board:1", kind: "inbound-message", summary: "Recruiter outreach", source: "mail", occurredAt: at(1) }, { db });
    expect(companyRollup(company.id, { db })).toMatchObject({ sent: 0, viewed: 0, replied: 0, rejected: 0, lastOutcome: null });
    expect(companyRollup(9999, { db })).toBeUndefined();
  });
});

describe("a name given without a company", () => {
  it("matches the only person of that name, so saving the same input twice makes one person", () => {
    const db = temp.db();
    const known = upsertPerson({ name: "Priya Raman", company: { name: "Harbor Talent" } }, { db });
    expect(upsertPerson({ name: "Priya Raman" }, { db }).id).toBe(known.id);
    expect(upsertPerson({ name: "Priya Raman", company: { name: "Juniper Analytics" } }, { db }).id).not.toBe(known.id);
  });
});
