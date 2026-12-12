import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { addCareerEvidence, linkCareerNodes, upsertCareerNode } from "../../experience-graph/index.js";
import { openIsolatedDb } from "../../store/db.js";
import { computeSkillBridge, findArchetype, targetRequirements } from "../skill-bridge.js";

// Every project and passage below is invented.
const NOW = "2026-12-10T00:00:00Z";
let db: DatabaseSync;

function seed() {
  const doc = (passage: string) => ({ sourceKind: "document" as const, source: "resume", passage });
  const kafka = upsertCareerNode({ kind: "skill", name: "Kafka", fluencyTier: "proficient", lastPracticedAt: "2026-10-01" }, { db });
  addCareerEvidence({ nodeId: kafka.id }, doc("Ran Kafka pipelines at 2M events per second."), { db });
  const java = upsertCareerNode({ kind: "skill", name: "Java", fluencyTier: "working", lastPracticedAt: "2019-06" }, { db });
  addCareerEvidence({ nodeId: java.id }, doc("Built Java services."), { db });
  const flink = upsertCareerNode({ kind: "skill", name: "Flink", confirmationState: "proposed" }, { db });
  const edge = linkCareerNodes({ fromId: kafka.id, toId: flink.id, relation: "transfers_to", rationale: "Same stream-processing model of partitions and offsets", confirmationState: "owner_confirmed" }, { db });
  addCareerEvidence({ edgeId: edge.id }, { sourceKind: "owner", source: "answer:flink", passage: "Kafka Streams work carries over.", ownerConfirmed: true, stance: "transferable" }, { db });
  upsertCareerNode({ kind: "skill", name: "Terraform" }, { db });
  return { kafka, java, flink };
}

const JD = {
  title: "Senior Data Engineer",
  text: "You will run Kafka and Flink pipelines on Kubernetes. Kafka experience is a must. Java and Terraform a plus.",
};

beforeEach(() => {
  db = openIsolatedDb();
});
afterEach(() => db.close());

describe("computeSkillBridge", () => {
  it("sorts each requirement into verified, rusty, bridge or delta, with evidence and framing", () => {
    seed();
    const report = computeSkillBridge(JD, { db, now: NOW });
    expect(report.summary).toEqual({ verified: 1, rusty: 1, bridge: 1, delta: 2, coverage: 0.4 });

    expect(report.verified[0]).toMatchObject({ requirement: "Kafka", weight: 2, foundBy: "graph", node: { name: "Kafka", fluencyTier: "proficient" } });
    expect(report.verified[0]!.evidence).toEqual([{ source: "resume", passage: "Ran Kafka pipelines at 2M events per second.", ownerConfirmed: false }]);
    expect(report.verified[0]!.freshness!.rusty).toBe(false);

    expect(report.rusty[0]).toMatchObject({ requirement: "Java", freshness: { rusty: true, basis: "last_practiced_at" } });

    expect(report.bridge[0]!.requirement).toBe("Flink");
    expect(report.bridge[0]!.bridges[0]).toMatchObject({ from: { name: "Kafka" }, relation: "transfers_to", ownerConfirmed: true });
    expect(report.bridge[0]!.bridges[0]!.framing).toMatch(/transferable experience, never as direct Flink/);

    // A named node with nothing behind it is unconfirmed; a word the graph lacks is unknown, never "missing".
    expect(report.delta.map((item) => [item.requirement, item.known, item.foundBy])).toEqual([
      ["Kubernetes", "unknown", "vocabulary"],
      ["Terraform", "unconfirmed", "graph"],
    ]);

    // Most wanted first (Kafka was verified, so nothing for it), cheapest first among equals.
    expect(report.plan.map((step) => [step.rank, step.requirement, step.action])).toEqual([
      [1, "Terraform", "confirm"],
      [2, "Java", "refresh"],
      [3, "Flink", "prove-transfer"],
      [4, "Kubernetes", "learn"],
    ]);
    expect(report.plan[3]!.steps[0]).toMatch(/unknown, not missing/);
  });

  it("is deterministic: the same graph, target and time give the same report", () => {
    seed();
    const first = JSON.stringify(computeSkillBridge(JD, { db, now: NOW }));
    expect(JSON.stringify(computeSkillBridge(JD, { db, now: NOW }))).toBe(first);
    // The order the JD names things in does not change the report.
    expect(JSON.stringify(computeSkillBridge({ ...JD, text: JD.text.split(". ").reverse().join(". ") }, { db, now: NOW }))).toBe(first);
  });

  it("freshness moves with the clock: a verified skill turns rusty when left long enough", () => {
    seed();
    expect(computeSkillBridge({ requirements: [{ name: "kafka" }] }, { db, now: NOW }).summary.verified).toBe(1);
    expect(computeSkillBridge({ requirements: [{ name: "kafka" }] }, { db, now: "2045-01-01T00:00:00Z" }).summary.rusty).toBe(1);
  });

  it("uses an archetype's stated requirements and weights", () => {
    seed();
    const archetypes = [{ name: "Streaming Architect", requirements: [{ name: "Flink", weight: 3 }, { name: "Event-Driven Architecture", weight: 2 }, { name: "Kafka" }] }];
    const archetype = findArchetype(archetypes, "streaming  architect")!;
    const report = computeSkillBridge({ title: archetype.name, requirements: archetype.requirements }, { db, now: NOW });
    expect(report.target).toEqual({ title: "Streaming Architect", requirements: 3 });
    expect(report.plan.map((step) => step.requirement)).toEqual(["Flink", "Event-Driven Architecture"]);
  });

  it("says nothing is known on an empty graph rather than claiming a gap", () => {
    const report = computeSkillBridge(JD, { db, now: NOW });
    expect(report.summary).toMatchObject({ verified: 0, delta: 5, coverage: 0 });
    expect(report.delta.every((item) => item.known === "unknown")).toBe(true);
    expect(computeSkillBridge({ text: "Nothing technical here." }, { db, now: NOW }).note).toMatch(/pass requirements outright/);
  });
});

describe("targetRequirements", () => {
  it("dedupes stated and found requirements and skips short names", () => {
    const found = targetRequirements({ requirements: [{ name: "kafka" }], text: "Kafka, Go and Python. Python again." }, []);
    expect(found).toEqual([
      { name: "kafka", weight: 1, foundBy: "stated" },
      { name: "Python", weight: 2, foundBy: "vocabulary" },
    ]);
  });
});
