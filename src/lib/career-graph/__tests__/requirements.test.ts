// The career graph matched to one application (PANT-2012). Every person,
// company and project here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { addCareerEvidence, linkCareerNodes, upsertCareerNode } from "../../store/career-graph.js";
import { closeDb } from "../../store/db.js";
import { careerGraphPromptBlock, careerGraphRequirements, careerGraphSources, careerGraphSummary } from "../requirements.js";

let dataDir: string;
let savedXdg: string | undefined;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-career-requirements-test-"));
  savedXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataDir;
});
afterEach(() => {
  closeDb();
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdg;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function seed() {
  const pos = upsertCareerNode({ kind: "project", name: "Tessellate POS" });
  const payments = upsertCareerNode({ kind: "domain", name: "payments" });
  const fintech = upsertCareerNode({ kind: "domain", name: "fintech" });
  const kafka = upsertCareerNode({ kind: "skill", name: "Kafka" });
  const rabbit = upsertCareerNode({ kind: "skill", name: "RabbitMQ" });
  const pulsar = upsertCareerNode({ kind: "skill", name: "Pulsar" });
  addCareerEvidence({ nodeId: pos.id }, { sourceKind: "document", source: "resume.pdf", passage: "Built the Tessellate POS card terminal service." });
  addCareerEvidence({ nodeId: kafka.id }, { sourceKind: "document", source: "resume.pdf", passage: "Ran Kafka event pipelines." });
  addCareerEvidence({ nodeId: rabbit.id }, { sourceKind: "document", source: "resume.pdf", passage: "Operated RabbitMQ clusters." });
  linkCareerNodes({ fromId: pos.id, toId: payments.id, relation: "in_domain" });
  const fintechEdge = linkCareerNodes({ fromId: pos.id, toId: fintech.id, relation: "cross_knowledge", rationale: "card-present payment flows" });
  addCareerEvidence({ edgeId: fintechEdge.id }, { sourceKind: "answer", source: "answer:fintech", passage: "POS work transfers", ownerConfirmed: true });
  // Two transfers to Pulsar: the owner-confirmed one ranks first.
  linkCareerNodes({ fromId: rabbit.id, toId: pulsar.id, relation: "cross_knowledge", rationale: "broker operations" });
  const kafkaEdge = linkCareerNodes({ fromId: kafka.id, toId: pulsar.id, relation: "cross_knowledge", rationale: "partitioned log streaming" });
  addCareerEvidence({ edgeId: kafkaEdge.id }, { sourceKind: "answer", source: "answer:pulsar", passage: "Kafka transfers to Pulsar", ownerConfirmed: true });
  return { kafka, fintechEdge, kafkaEdge };
}

const LISTING = [
  "Senior event platform engineer, fintech",
  "You will run Kafka and Apache Pulsar for our fintech ledger, with HIPAA-grade audit trails.",
];

describe("careerGraphRequirements", () => {
  it("an empty graph matches nothing, so a draft reads no graph block", () => {
    expect(careerGraphRequirements(LISTING)).toEqual([]);
    expect(careerGraphPromptBlock([])).toBeUndefined();
  });

  it("splits a listing's requirements into direct, cross-knowledge and unknown, in that order", () => {
    seed();
    const found = careerGraphRequirements(LISTING);
    expect(found.map((r) => [r.requirement, r.status])).toEqual([
      ["Kafka", "direct"],
      ["fintech", "cross_knowledge"],
      ["Pulsar", "cross_knowledge"],
      ["Healthcare", "unknown"],
    ]);
    // "fintech" names a graph node, so the umbrella "Financial services" domain is not asked about as well.
    expect(found.find((r) => r.requirement === "Kafka")!.crossKnowledge).toEqual([]);
    expect(found.find((r) => r.requirement === "Pulsar")!.crossKnowledge.map((c) => [c.from, c.ownerConfirmed])).toEqual([
      ["Kafka", true],
      ["RabbitMQ", false],
    ]);
  });

  it("matches whole names only, and never a project as a requirement", () => {
    seed();
    expect(careerGraphRequirements(["We use Kafkaesque processes at Tessellate POS"])).toEqual([
      expect.objectContaining({ requirement: "Financial services", status: "unknown" }),
    ]);
  });
});

describe("the prompt block, grounding sources and summary keep the three kinds apart", () => {
  it("cites direct evidence as graph:, transfers as graph-cross:, and lists unknowns without claiming them", () => {
    const { kafka, fintechEdge, kafkaEdge } = seed();
    const found = careerGraphRequirements(LISTING);
    const block = careerGraphPromptBlock(found)!;
    const data = JSON.parse(block.slice(block.indexOf("{")));
    expect(data.direct).toEqual([{ requirement: "Kafka", evidence: [{ source: `graph:${kafka.id}`, name: "Kafka", passage: "Ran Kafka event pipelines." }] }]);
    expect(data.crossKnowledge).toContainEqual({
      requirement: "fintech",
      transferableFrom: [{ source: `graph-cross:${fintechEdge.id}`, from: "Tessellate POS", rationale: "card-present payment flows" }],
    });
    expect(data.unknown).toEqual(["Healthcare"]);
    expect(block).toMatch(/NOT direct experience/);
    expect(block).toMatch(/not evidence of a lack/);

    const sources = careerGraphSources(found);
    expect(sources.get(`graph:${kafka.id}`)).toMatch(/^Direct experience \(skill\): Kafka\./);
    expect(sources.get(`graph-cross:${kafkaEdge.id}`)).toBe(
      "Transferable experience, not direct experience of Pulsar: Kafka transfers to Pulsar. The applicant's reason: partitioned log streaming",
    );
    expect([...sources.keys()].some((id) => /healthcare/i.test(sources.get(id)!))).toBe(false);

    expect(careerGraphSummary(found)).toEqual({
      direct: ["Kafka"],
      crossKnowledge: [
        { from: "Tessellate POS", to: "fintech", rationale: "card-present payment flows" },
        { from: "Kafka", to: "Pulsar", rationale: "partitioned log streaming" },
      ],
      unknown: ["Healthcare"],
    });
  });
});
