// People and company memory over MCP (#301): remember_person, get_person,
// search_people, and generate_prep_packet loading the history first.
// Invented names throughout.
import { describe, expect, it, vi } from "vitest";

const { mockGeneratePrepPacket } = vi.hoisted(() => ({ mockGeneratePrepPacket: vi.fn() }));
vi.mock("../../lib/apply/prep.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/apply/prep.js")>();
  return { ...actual, generatePrepPacket: mockGeneratePrepPacket };
});

import { getDb, recordApplication, recordScan } from "../../lib/store/index.js";
import { generatePrepPacketFor } from "../tools/drafts.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const PRIYA = {
  name: "Priya Raman",
  role: "Technical Recruiter",
  company: { name: "Harbor Talent", kind: "agency" },
  handles: [{ channel: "email", handle: "priya@harbor.example" }],
  facts: [{ text: "Hires for platform teams", source: "owner", date: "2026-03-02" }],
  interactions: [{ kind: "call-note", summary: "Intro call; she will send the brief to me at owner@mailbox.example", source: "owner", date: "2026-03-03T10:00:00.000Z" }],
};

type View = { person: { id: number; name: string; handles: unknown[] }; facts: Array<{ text: string; source: string; date: string }>; interactions: Array<{ summary: string }>; contactDetailsRedacted: boolean };

describe("remember_person / get_person / search_people", () => {
  it("saves a person with sourced, dated facts and reads them back, without contact details by default", async () => {
    const saved = parseJsonResult(await callTool("remember_person", PRIYA)) as View;
    expect(saved.person).toMatchObject({ name: "Priya Raman", role: "Technical Recruiter", company: { name: "Harbor Talent", kind: "agency" }, handles: [] });
    expect(saved.facts).toEqual([{ id: expect.any(Number), text: "Hires for platform teams", source: "owner", date: "2026-03-02T00:00:00.000Z" }]);
    expect(saved.interactions[0]!.summary).toBe("Intro call; she will send the brief to me at [email removed]");
    expect(saved.contactDetailsRedacted).toBe(true);

    const got = parseJsonResult(await callTool("get_person", { id: saved.person.id })) as View;
    expect(got).toEqual(saved);
    const full = parseJsonResult(await callTool("get_person", { id: saved.person.id, include_contact_details: true })) as View;
    expect(full.person.handles).toEqual([{ channel: "email", handle: "priya@harbor.example" }]);
  });

  it("is idempotent: the same call twice leaves one person, one fact, one interaction", async () => {
    const first = parseJsonResult(await callTool("remember_person", PRIYA)) as View;
    const second = parseJsonResult(await callTool("remember_person", PRIYA)) as View;
    expect(second).toEqual(first);
    const found = parseJsonResult(await callTool("search_people", { query: "Raman" })) as { people: View[]; backend: string };
    expect(found.people).toHaveLength(1);
    expect(found.backend).toBe("local");
  });

  it("searches by company and by what was said, and says so when nobody matches", async () => {
    await callTool("remember_person", PRIYA);
    const byCompany = parseJsonResult(await callTool("search_people", { query: "harbor talent" })) as { people: View[] };
    expect(byCompany.people.map((p) => p.person.name)).toEqual(["Priya Raman"]);
    const bySaid = parseJsonResult(await callTool("search_people", { query: "platform teams" })) as { people: View[] };
    expect(bySaid.people).toHaveLength(1);
    expect(parseJsonResult(await callTool("search_people", { query: "zebra" }))).toEqual({ people: [], notes: [], backend: "local", fellBack: false });
  });

  it("rejects bad input with a clear error", async () => {
    expect(expectToolError(await callTool("get_person", {}))).toContain("pass exactly one of `id` or `gig_key`");
    expect(expectToolError(await callTool("get_person", { id: 4242 }))).toContain("no person with id 4242");
    expect(expectToolError(await callTool("remember_person", { role: "Recruiter" }))).toContain("needs a name");
    expectToolError(await callTool("remember_person", { name: "Priya Raman", facts: [{ text: "No source given" }] }));
    expectToolError(await callTool("remember_person", { name: "Priya Raman", interactions: [{ kind: "fact", summary: "Wrong kind", source: "owner" }] }));
  });

  it("get_person with gig_key returns the application's history with ids to cite", async () => {
    recordScan([{ sourceId: "board", gigs: [makeGig({ sourceId: "board", externalId: "1", title: "Staff Engineer", company: "Northwind Robotics" })] }]);
    recordApplication({ gigKey: "board:1", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-03-01T09:00:00.000Z" });
    await callTool("remember_person", {
      name: "Sam Okafor",
      role: "VP Engineering",
      company: { name: "Northwind Robotics" },
      applications: [{ gigKey: "board:1", relation: "hiring-manager" }],
      interactions: [{ kind: "interview", summary: "First round: system design", source: "owner", date: "2026-03-05T10:00:00.000Z", gigKey: "board:1" }],
    });

    const history = parseJsonResult(await callTool("get_person", { gig_key: "board:1" })) as {
      application: { title: string; company: string };
      companies: Array<{ rollup: { sent: number; replied: number; lastOutcome: { outcome: string } } }>;
      people: Array<{ name: string; relation: string }>;
      citations: Array<{ id: string; kind: string; who: string }>;
    };
    expect(history.application).toEqual({ title: "Staff Engineer", company: "Northwind Robotics" });
    expect(history.companies[0]!.rollup).toMatchObject({ sent: 1, replied: 1, lastOutcome: { outcome: "interview" } });
    expect(history.people).toMatchObject([{ name: "Sam Okafor", relation: "hiring-manager" }]);
    expect(history.citations).toMatchObject([{ id: "H1", kind: "interview", who: "Sam Okafor" }]);
  });
});

describe("generate_prep_packet", () => {
  it("loads the person and company history and hands it to the generator", async () => {
    recordScan([{ sourceId: "board", gigs: [makeGig({ sourceId: "board", externalId: "1", title: "Staff Engineer", company: "Northwind Robotics" })] }]);
    await callTool("remember_person", {
      name: "Sam Okafor",
      company: { name: "Northwind Robotics" },
      applications: [{ gigKey: "board:1", relation: "hiring-manager" }],
      facts: [{ text: "Cares most about on-call experience", source: "owner", date: "2026-03-02" }],
    });
    mockGeneratePrepPacket.mockResolvedValue({ score: 80, rationale: "", topStrengths: [], keyGaps: [], recommendation: "", predictedQuestions: [], starlaStories: [], atsScore: { keywordOverlapScore: 1, matchedKeywords: [], missingKeywords: [], resumeTweaks: [], parseabilityIssues: [], resumeChecked: false } });
    const drafting = await import("../../lib/config/env-store.js");
    vi.spyOn(drafting, "resolveLlmCredential").mockReturnValue({ kind: "claude-code-harness" });
    const save = await import("../../lib/config/save.js");
    const { validConfigDoc } = await import("./mcp-test-helpers.js");
    vi.spyOn(save, "readRawConfig").mockReturnValue(validConfigDoc());

    await generatePrepPacketFor("board:1");

    const context = mockGeneratePrepPacket.mock.calls[0]![5] as { relationshipHistory: { gigKey: string; people: Array<{ name: string }>; citations: Array<{ id: string; summary: string }> } };
    expect(context.relationshipHistory.gigKey).toBe("board:1");
    expect(context.relationshipHistory.people.map((p) => p.name)).toEqual(["Sam Okafor"]);
    expect(context.relationshipHistory.citations).toMatchObject([{ id: "H1", summary: "Cares most about on-call experience" }]);
  });
});

describe("legacy answers_used rows (PANT-2178)", () => {
  it("remember_person and search_people still work when an application holds a key=value answers_used", async () => {
    recordScan([{ sourceId: "board", gigs: [makeGig({ sourceId: "board", externalId: "7", title: "Staff Engineer", company: "Harbor Talent" })] }]);
    recordApplication({ gigKey: "board:7", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-03-01T09:00:00.000Z" });
    getDb().prepare("UPDATE applications SET answers_used = ? WHERE gig_key = ?").run("phone=903-555-0100", "board:7");
    const saved = parseJsonResult(await callTool("remember_person", { ...PRIYA, applications: [{ gigKey: "board:7", relation: "recruiter" }] })) as View;
    expect(saved.person.name).toBe("Priya Raman");
    const found = parseJsonResult(await callTool("search_people", { query: "harbor talent" })) as { people: View[] };
    expect(found.people.map((p) => p.person.name)).toEqual(["Priya Raman"]);
  });
});
