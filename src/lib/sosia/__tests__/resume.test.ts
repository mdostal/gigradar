// PANT-4258: the tailored resume reads Sosia once Sosia owns the career
// records. Sosia is a stub answer or a stand-in command; never a real twin.
// Every person, company and URL here is invented.
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tailorResume, tailoringFallbackReason, verifyTailoredResume } from "../../documents/tailored-resume.js";
import { addCareerEvidence, listCareerEdges, listCareerEvidence, listCareerNodes, listSkillVersions, upsertCareerNode } from "../../store/career-graph.js";
import { openIsolatedDb } from "../../store/db.js";
import { recordScan } from "../../store/gigs.js";
import { SosiaUnavailableError } from "../compare.js";
import { resumeCareerFacts, sosiaResumeGraph, type SosiaResumeAnswer, type SosiaResumeClient } from "../resume.js";
import { applySosiaSwitch, SosiaOwnsCareerFactsError } from "../switch.js";

const SINCE = "2026-03-02T10:00:00.000Z";
const own = { mode: "own" as const, switchedAt: SINCE, wayBackUntil: "2026-03-16T10:00:00.000Z" };
const settings = { sosia: { enabled: true, command: ["sosia-stand-in"] } };
const NOW = new Date("2026-03-03T00:00:00.000Z");
const HEADER = { name: "Ada Example", headline: "Platform engineer", email: "ada@example.com" };
const LISTING = { title: "Staff platform engineer", description: "You will run Kafka in TypeScript services for a sensor network." };
const fakeSosia = (script: string) => [process.execPath, "-e", script, "--"];

const ANSWER: SosiaResumeAnswer = {
  facts: [
    {
      link: "sosia:fact/11",
      kind: "employer",
      name: "Harbor Kilnworks",
      start: "2018-01",
      end: "2022-05",
      versions: [],
      evidence: [
        { link: "sosia:evidence/21", from: "document", stance: null, says: "Led the Kafka cutover for the Harbor kiln sensor network." },
        { link: "sosia:evidence/22", from: "document", stance: "affirms", says: "Owned the TypeScript services behind the kiln sensor dashboards." },
      ],
    },
    { link: "sosia:fact/12", kind: "role", name: "Lead Engineer", start: "2019-02", end: "2022-05", versions: [], evidence: [] },
    {
      link: "sosia:fact/13",
      kind: "skill",
      name: "Kafka",
      versions: [{ version: "3.6", start: null, end: null }],
      evidence: [{ link: "sosia:evidence/23", from: "test", says: "Ran Kafka event pipelines for sensor data." }],
    },
    {
      link: "sosia:fact/14",
      kind: "skill",
      name: "TypeScript",
      versions: [],
      evidence: [{ link: "sosia:evidence/24", from: "answer", answer: true, stance: "affirms", ownerConfirmed: true, says: "Q: TypeScript? A: Wrote TypeScript services daily." }],
    },
    { link: "sosia:fact/15", kind: "trophy", name: "Not a kind GigRadar knows", versions: [], evidence: [] },
  ],
  edges: [
    { from: "sosia:fact/12", to: "sosia:fact/11", relation: "role_at" },
    { from: "sosia:fact/11", to: "sosia:fact/13", relation: "uses_skill" },
    { from: "sosia:fact/11", to: "sosia:fact/14", relation: "uses_skill" },
    { from: "sosia:fact/13", to: "sosia:fact/14", relation: "cross_knowledge" },
    { from: "sosia:fact/13", to: "sosia:fact/99", relation: "uses_skill" },
  ],
};

const client = (answer: SosiaResumeAnswer = ANSWER, seen: string[] = []): SosiaResumeClient => ({
  resume: async (text) => {
    seen.push(text);
    return answer;
  },
});

let db: DatabaseSync;
beforeEach(() => {
  db = openIsolatedDb();
});
afterEach(() => db.close());

function gig() {
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId: "s1", ...LISTING, company: "Contoso", url: "https://jobs.example.com/s1" }] }], { db });
  return "exampleboard:s1";
}

/** GigRadar's own records from before the switch: a different employer that must not reach the resume. */
function oldTables() {
  const employer = upsertCareerNode({ kind: "employer", name: "Quiet Mill", attributes: { start: "2023-01" } }, { db });
  addCareerEvidence({ nodeId: employer.id }, { sourceKind: "document", source: "resume.pdf", passage: "Ran the Kafka and TypeScript stack at the Quiet Mill." }, { db });
}

describe("resumeCareerFacts", () => {
  it("is undefined while GigRadar owns the records, and asks Sosia nothing about the listing", async () => {
    const seen: string[] = [];
    expect(await resumeCareerFacts(LISTING, {}, { db, resumeClient: client(ANSWER, seen) })).toBeUndefined();
    expect(await resumeCareerFacts(LISTING, settings, { db, now: NOW, ask: async () => ({ mode: "mirror", switchedAt: null, wayBackUntil: null }), resumeClient: client(ANSWER, seen) })).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it("builds the resume from Sosia's answer once Sosia owns the records, every graph line cited to Sosia", async () => {
    oldTables();
    const key = gig();
    const seen: string[] = [];
    const facts = await resumeCareerFacts(LISTING, settings, { db, now: NOW, ask: async () => own, resumeClient: client(ANSWER, seen) });
    expect(facts).toBeDefined();
    expect(seen).toEqual([`${LISTING.title}\n${LISTING.description}`]);
    try {
      expect(tailoringFallbackReason(LISTING, { db, facts })).toBeNull();
      const { record } = tailorResume(key, { db, header: HEADER, facts, now: "2026-03-03T00:00:00.000Z" });
      expect(record.grounding.warnings).toEqual([]);
      expect(record.status).toBe("ready");
      expect(record.markdown).toContain("### Harbor Kilnworks · 2018-01 – 2022-05");
      expect(record.markdown).toContain("Lead Engineer · 2019-02 – 2022-05");
      expect(record.markdown).toContain("- Led the Kafka cutover for the Harbor kiln sensor network.");
      expect(record.markdown).toContain("- Kafka 3.6");
      // GigRadar's own tables are not read, and the owner's answer backs the graph but is never a bullet.
      expect(record.markdown).not.toContain("Quiet Mill");
      expect(record.markdown).not.toContain("daily");
      const cited = (text: string) => record.citations.find((c) => c.text === text)?.ids;
      expect(cited("Led the Kafka cutover for the Harbor kiln sensor network.")).toEqual(["sosia:fact/11"]);
      expect(cited("Kafka 3.6")).toEqual(["sosia:fact/13"]);
      expect(record.citations.flatMap((c) => c.ids).filter((id) => id.startsWith("graph"))).toEqual([]);
      // The facts are Sosia's: GigRadar does not hold them to re-check.
      const check = verifyTailoredResume(record.id, { db });
      expect(check.stale).toEqual([]);
      expect(check.unchecked).toEqual(expect.arrayContaining(["sosia:fact/11", "sosia:fact/13", "profile:name"]));
    } finally {
      facts?.db.close();
    }
  });

  it("makes no resume when Sosia owns the records and does not answer, and never falls back to the old tables", async () => {
    oldTables();
    const down: SosiaResumeClient = { resume: () => Promise.reject(new SosiaUnavailableError("timed out after 5000 ms")) };
    const error = await resumeCareerFacts(LISTING, settings, { db, now: NOW, ask: async () => own, resumeClient: down }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SosiaOwnsCareerFactsError);
    expect((error as Error).message).toBe(
      `GigRadar no longer keeps its own career facts: Sosia owns them since ${SINCE}. Sosia did not answer (timed out after 5000 ms), so no tailored resume was made. Try again once Sosia answers.`,
    );
  });

  it("keeps a switch it saw with the setting turned off: no resume, not the old tables", async () => {
    applySosiaSwitch(own, { db });
    await expect(resumeCareerFacts(LISTING, {}, { db, resumeClient: client() })).rejects.toThrow("Sosia did not answer (the Sosia setting is off), so no tailored resume was made");
  });

  it("asks `<command> resume -- <listing>` through the configured command, and refuses an answer it cannot read", async () => {
    applySosiaSwitch(own, { db });
    const answer = JSON.stringify({ facts: [{ link: "sosia:fact/1", kind: "skill", name: "Kafka" }], edges: [] });
    const script = `const a = process.argv.slice(1); a[0] === 'switch' ? process.exit(1) : a[0] === 'resume' && a[1] === '--' && a[2].startsWith('Staff') ? console.log(${JSON.stringify(answer)}) : process.exit(2)`;
    const facts = await resumeCareerFacts(LISTING, { sosia: { enabled: true, command: fakeSosia(script) } }, { db });
    try {
      expect(listCareerNodes({}, { db: facts!.db }).map(({ name }) => name)).toEqual(["Kafka"]);
    } finally {
      facts?.db.close();
    }
    const odd = "const a = process.argv.slice(1); a[0] === 'switch' ? process.exit(1) : console.log(JSON.stringify({ facts: [{ link: 'twin.db', kind: 'skill', name: 'Kafka' }], edges: [] }))";
    await expect(resumeCareerFacts(LISTING, { sosia: { enabled: true, command: fakeSosia(odd) } }, { db })).rejects.toThrow("Sosia did not answer (it returned an answer GigRadar could not read)");
  });
});

describe("sosiaResumeGraph", () => {
  it("loads facts, versions, evidence and links as Sosia gave them, and leaves out what GigRadar does not know", () => {
    const { db: graph, cite } = sosiaResumeGraph(ANSWER);
    try {
      const nodes = listCareerNodes({}, { db: graph });
      expect(nodes.map(({ name }) => name).sort()).toEqual(["Harbor Kilnworks", "Kafka", "Lead Engineer", "TypeScript"]);
      const byName = new Map(nodes.map((node) => [node.name, node]));
      expect(cite(byName.get("Kafka")!.id)).toBe("sosia:fact/13");
      expect(listSkillVersions(byName.get("Kafka")!.id, { db: graph }).map(({ version }) => version)).toEqual(["3.6"]);
      // A passed test is shown as a repo is; an owner's answer keeps the answer: source the engine reads.
      expect(listCareerEvidence({ nodeId: byName.get("Kafka")!.id }, { db: graph })).toMatchObject([{ sourceKind: "repo", source: "sosia:evidence/23" }]);
      expect(listCareerEvidence({ nodeId: byName.get("TypeScript")!.id }, { db: graph })).toMatchObject([
        { sourceKind: "answer", source: "answer:sosia:evidence/24", stance: "affirms", ownerConfirmed: true },
      ]);
      // Cross-knowledge is not carried, and a link to a fact Sosia did not give is dropped.
      expect(listCareerEdges({}, { db: graph }).map(({ relation }) => relation).sort()).toEqual(["role_at", "uses_skill", "uses_skill"]);
    } finally {
      graph.close();
    }
  });
});
