// Career Knowledge Graph (PANT-2011): store, ingestion, query and the deep
// dive. Every person, company, project and URL here is invented.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ProfileNode, ProfileTree } from "../../profile-ingestion/tree.js";
import {
  addCareerEvidence,
  careerGraphStats,
  careerNodeKey,
  findCareerNode,
  getCareerNodeDetail,
  linkCareerNodes,
  listCareerEdges,
  listCareerEvidence,
  listSkillVersions,
  removeCareerNode,
  upsertCareerNode,
  upsertSkillVersion,
} from "../../store/career-graph.js";
import { closeDb } from "../../store/db.js";
import type { StoredApplicantAnswer } from "../../store/types.js";
import { answerStance, importApplicantAnswers, importProfileTree, importRepo, writeBackOwnerAnswer } from "../ingest.js";
import { nextDeepDiveQuestions, recordDeepDiveAnswer } from "../interview.js";
import { assessKnowledge, proposeCrossKnowledge, searchCareerGraph } from "../query.js";

// The graph functions read the default DB (getDb()), so each test gets its own data dir.
let dataDir: string;
let savedXdg: string | undefined;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-career-graph-test-"));
  savedXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataDir;
});
afterEach(() => {
  closeDb();
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdg;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const ev = (source: string, passage: string) => ({ source, passage, offset: 0 });
const node = (kind: ProfileNode["kind"], name: string, extra: Partial<ProfileNode> = {}): ProfileNode => ({
  kind,
  name,
  evidence: [ev("/docs/resume.md", `${name} line`)],
  children: [],
  dates: [],
  ...extra,
});

describe("store", () => {
  it("merges attributes without letting a missing fact erase a known one", () => {
    const first = upsertCareerNode({ kind: "project", name: "Lantern Ledger", attributes: { users: "40k", repo: "https://git.example.test/lantern" } });
    const again = upsertCareerNode({ kind: "project", name: "lantern ledger", attributes: { users: null, region: "eu" } });
    expect(again.id).toBe(first.id);
    expect(again.attributes).toEqual({ users: "40k", repo: "https://git.example.test/lantern", region: "eu" });
  });

  it("keys employers without legal suffixes", () => {
    expect(careerNodeKey("employer", "Quillfeather Labs, Inc.")).toBe(careerNodeKey("employer", "Quillfeather Labs"));
  });

  it("refuses a cross_knowledge edge without a rationale and a self-link", () => {
    const a = upsertCareerNode({ kind: "project", name: "Tessellate POS" });
    const b = upsertCareerNode({ kind: "domain", name: "Financial services" });
    expect(() => linkCareerNodes({ fromId: a.id, toId: b.id, relation: "cross_knowledge" })).toThrow(/rationale/);
    expect(() => linkCareerNodes({ fromId: a.id, toId: a.id, relation: "related_to" })).toThrow(/itself/);
    const edge = linkCareerNodes({ fromId: a.id, toId: b.id, relation: "cross_knowledge", rationale: "card-present payment flows" });
    expect(linkCareerNodes({ fromId: a.id, toId: b.id, relation: "cross_knowledge", rationale: "card-present payment flows" }).id).toBe(edge.id);
  });

  it("keeps a skill's version history and only on skills", () => {
    const java = upsertCareerNode({ kind: "skill", name: "Java" });
    upsertSkillVersion({ skillId: java.id, version: "1.4", start: "2004", end: "2007" });
    upsertSkillVersion({ skillId: java.id, version: "21", start: "2024" });
    upsertSkillVersion({ skillId: java.id, version: "1.4", note: "first job" });
    expect(listSkillVersions(java.id).map((v) => [v.version, v.start, v.note])).toEqual([
      ["1.4", "2004", "first job"],
      ["21", "2024", null],
    ]);
    const project = upsertCareerNode({ kind: "project", name: "Dovetail" });
    expect(() => upsertSkillVersion({ skillId: project.id, version: "1" })).toThrow();
  });

  it("dedupes evidence and removes it with its node", () => {
    const n = upsertCareerNode({ kind: "client", name: "Brindle Health" });
    addCareerEvidence({ nodeId: n.id }, { sourceKind: "document", source: "/a.md", passage: "Brindle Health" });
    addCareerEvidence({ nodeId: n.id }, { sourceKind: "document", source: "/a.md", passage: "Brindle Health" });
    expect(listCareerEvidence({ nodeId: n.id })).toHaveLength(1);
    expect(removeCareerNode(n.id)).toBe(true);
    expect(listCareerEvidence({ nodeId: n.id })).toHaveLength(0);
  });
});

describe("ingest", () => {
  const tree: ProfileTree = {
    people: [node("person", "Imogen Vale")],
    employers: [
      node("employer", "Quillfeather Labs", {
        dates: [{ start: "2018-01", end: "2021-06", evidence: [ev("/docs/resume.md", "2018 – 2021")] }],
        children: [
          node("role", "Staff Engineer"),
          node("client", "Brindle Health"),
          node("project", "Tessellate POS", { overrides: [{ topic: "tessellate-rename", statement: "It was called Tessellate POS" }] }),
          node("skill", "Kafka"),
        ],
      }),
    ],
    other: [node("skill", "Terraform")],
  };

  it("imports the career tree as nodes, typed edges and evidence, and is idempotent", () => {
    const first = importProfileTree({ tree });
    expect(first.nodes).toBe(6);
    const stats = careerGraphStats();
    importProfileTree({ tree });
    expect(careerGraphStats()).toEqual(stats);
    expect(findCareerNode("person" as never, "Imogen Vale")).toBeNull();
    const employer = findCareerNode("employer", "Quillfeather Labs")!;
    expect(employer.attributes).toMatchObject({ start: "2018-01", end: "2021-06" });
    const relations = listCareerEdges({ nodeId: employer.id }).map((e) => e.relation).sort();
    expect(relations).toEqual(["client_of", "part_of", "role_at", "uses_skill"]);
    const project = findCareerNode("project", "Tessellate POS")!;
    const evidence = listCareerEvidence({ nodeId: project.id });
    expect(evidence.find((e) => e.ownerConfirmed)?.passage).toBe("It was called Tessellate POS");
  });

  it("keeps conflicting dates as variants instead of picking one", () => {
    importProfileTree({
      tree: {
        people: [],
        employers: [
          node("employer", "Marlow Freight", {
            dates: [
              { start: "2012", end: "2016", evidence: [] },
              { start: "2013", end: "2017", evidence: [] },
            ],
          }),
        ],
        other: [],
      },
    });
    const attributes = findCareerNode("employer", "Marlow Freight")!.attributes;
    expect(attributes.start).toBeUndefined();
    expect(attributes.dateVariants).toEqual(["2012 – 2016", "2013 – 2017"]);
  });

  it("attaches answers to the nodes they name and reports the rest, ignoring profile rules", () => {
    importProfileTree({ tree });
    const answer = (topic: string, text: string, category: string | null = null): StoredApplicantAnswer => ({
      topic,
      question: "Tell us more",
      answer: text,
      category,
      source: "owner",
      savedBy: "owner",
      updatedAt: "2026-12-01T00:00:00Z",
    });
    const report = importApplicantAnswers([
      answer("kafka-scale", "Ran Kafka at 2M events a minute"),
      answer("hobby", "I sail on weekends"),
      answer("rule", "Kafka", "profile-rule"),
    ]);
    expect(report.unlinkedAnswers).toEqual(["hobby"]);
    const kafka = findCareerNode("skill", "Kafka")!;
    expect(listCareerEvidence({ nodeId: kafka.id }).some((e) => e.sourceKind === "answer" && e.ownerConfirmed)).toBe(true);
  });

  it("reads an answer's stance: only an affirming answer is direct experience (PANT-2012)", () => {
    expect(answerStance("Yes")).toBe("affirms");
    expect(answerStance("Four years running it in production.")).toBe("affirms");
    expect(answerStance("3 years")).toBe("affirms");
    expect(answerStance("No")).toBe("denies");
    expect(answerStance("None.")).toBe("denies");
    expect(answerStance("I haven't used it")).toBe("denies");
    expect(answerStance("n/a")).toBe("denies");
    expect(answerStance("Not directly, but I ran Kafka, which is similar.")).toBe("transferable");
    expect(answerStance("No direct experience; comparable work on RabbitMQ.")).toBe("transferable");
    expect(answerStance("Mostly backend work, never on call")).toBe("unclear");
    expect(answerStance("I have led three Pulsar migrations", ["Pulsar"])).toBe("affirms");
    expect(answerStance("I've used it at Acme for 3 years")).toBe("affirms");
    expect(answerStance("Yes, I ran Pulsar in production", ["Pulsar"])).toBe("affirms");
    expect(answerStance("Yes, at a clinic network.")).toBe("affirms");
  });

  it("an answer the classifier does not recognise as a plain yes is unclear, never affirming (PANT-2012 review)", () => {
    for (const reply of [
      "Just Kafka",
      "Mostly Kafka",
      "Barely",
      "Only read the docs",
      "A little",
      "Limited",
      "Minimal",
      "Hardly any",
      "Learning it now",
      "Planning to",
      "I wish",
      "I'm afraid I can't claim that",
      "Very little, I mainly used Kafka",
      "Yes, a little",
      "I have only read the docs",
    ]) {
      expect([reply, answerStance(reply)]).toEqual([reply, "unclear"]);
    }
    expect(answerStance("Unfortunately no")).toBe("unclear");
  });

  it("only whole recognised answer shapes affirm: a bare I have, a bare number or a zero word never does (PANT-2012 review 3)", () => {
    for (const reply of [
      "I have zero Pulsar experience",
      "I have zero",
      "I have yet to use it",
      "I have heard of it",
      "I had a look at the docs",
      "I have been meaning to try it",
      "I have friends who use it",
      "1 day",
      "3",
      "3/10",
      "I do know of it",
      "I used a competitor",
      "I worked next to the team that ran it",
      "I had a colleague who ran it",
      "I do, but for a weekend project",
      "I have absolutely zero",
      "I do",
      "I have",
    ]) {
      expect([reply, answerStance(reply, ["Pulsar"])]).toEqual([reply, expect.not.stringMatching(/^affirms$/)]);
    }
  });

  it("an answer naming the adjacent tool instead of the asked one is transferable for the asked one, not affirming", () => {
    const kafka = upsertCareerNode({ kind: "skill", name: "Kafka" });
    const pulsar = upsertCareerNode({ kind: "skill", name: "Pulsar" });
    const redis = upsertCareerNode({ kind: "skill", name: "Redis" });
    linkCareerNodes({ fromId: kafka.id, toId: pulsar.id, relation: "cross_knowledge", rationale: "both are log brokers" });
    const adjacent = writeBackOwnerAnswer({ topic: "pulsar", question: "Describe your Pulsar experience", answer: "Yes, Kafka", category: null });
    expect(adjacent.written?.map((w) => [w.name, w.stance]).sort()).toEqual([["Kafka", "affirms"], ["Pulsar", "transferable"]]);
    const unrelated = writeBackOwnerAnswer({ topic: "redis", question: "Describe your Redis experience", answer: "Yes, Kafka", category: null });
    expect(unrelated.written?.find((w) => w.nodeId === redis.id)?.stance).toBe("unclear");
  });

  it("a bulk-imported No stays on the node as evidence but never backs it", () => {
    const pulsar = upsertCareerNode({ kind: "skill", name: "Pulsar" });
    const report = importApplicantAnswers([
      { topic: "pulsar", question: "Do you have Pulsar experience?", answer: "No", category: null, source: "owner", savedBy: "owner", updatedAt: "2026-12-01T00:00:00Z" },
    ]);
    expect(report.written).toMatchObject([{ nodeId: pulsar.id, stance: "denies", created: false }]);
    expect(listCareerEvidence({ nodeId: pulsar.id })).toMatchObject([{ sourceKind: "answer", stance: "denies" }]);
    expect(assessKnowledge("Pulsar")).toMatchObject({ status: "unknown", direct: [], ownerAnswers: [] });
  });

  it("an owner write-back names the industry a question asks about, creating its domain node once", () => {
    const first = writeBackOwnerAnswer({ topic: "healthcare", question: "Any healthcare experience?", answer: "No", category: null });
    const again = writeBackOwnerAnswer({ topic: "healthcare-v2", question: "Have you worked in healthcare?", answer: "Yes, at a clinic network.", category: null });
    expect(first.written).toMatchObject([{ kind: "domain", stance: "denies", created: true }]);
    expect(again.written).toMatchObject([{ nodeId: first.written![0]!.nodeId, stance: "affirms", created: false }]);
    expect(first.unlinkedAnswers).toEqual([]);
  });

  describe("repos", () => {
    let repo: string;
    beforeEach(() => {
      repo = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-graph-repo-"));
      fs.writeFileSync(
        path.join(repo, "README.md"),
        "# Pantry Pal\n\n![badge](https://img.example.test/b.svg)\n\nPantry Pal turns recipe photos into shopping lists.\n\nLive at https://pantry-pal.vercel.app and https://apps.apple.com/app/id000000.\n",
      );
      fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({ name: "pantry-pal", dependencies: { next: "^15.2.0", stripe: "14.1.0" }, devDependencies: { typescript: "~5.6.3", lodash: "4" } }, null, 2),
      );
      fs.writeFileSync(
        path.join(repo, "pom.xml"),
        "<project>\n<parent>\n<groupId>org.springframework.boot</groupId>\n<artifactId>spring-boot-starter-parent</artifactId>\n<version>3.2.1</version>\n</parent>\n<properties>\n<java.version>17</java.version>\n</properties>\n</project>\n",
      );
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://user:tok@git.example.test/pantry-pal.git"]);
    });
    afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

    it("imports a repo's summary, skills with versions, deployments and origin, never a credential", async () => {
      const report = await importRepo(repo);
      expect(report.failures).toEqual([]);
      const project = findCareerNode("project", "pantry-pal")!;
      expect(project.summary).toBe("Pantry Pal turns recipe photos into shopping lists.");
      expect(project.attributes.repo).toBe("https://git.example.test/pantry-pal.git");
      const detail = getCareerNodeDetail(project.id)!;
      const skills = detail.edges.filter((e) => e.relation === "uses_skill").map((e) => e.other.name).sort();
      expect(skills).toEqual(["Java", "Next.js", "Spring Boot", "Stripe", "TypeScript"]);
      const spring = findCareerNode("skill", "Spring Boot")!;
      expect(listSkillVersions(spring.id).map((v) => v.version)).toEqual(["3.2.1"]);
      expect(listSkillVersions(findCareerNode("skill", "Java")!.id).map((v) => v.version)).toEqual(["17"]);
      const deployments = detail.edges.filter((e) => e.relation === "deployed_as").map((e) => e.other.name).sort();
      expect(deployments).toEqual(["https://apps.apple.com/app/id000000", "https://pantry-pal.vercel.app"]);
      expect(JSON.stringify(detail)).not.toContain("tok@");
      // Every repo edge carries the manifest line it came from.
      const stripeEdge = detail.edges.find((e) => e.other.name === "Stripe")!;
      expect(stripeEdge.evidence[0]!.passage).toBe('"stripe": "14.1.0"');
    });

    it("reports a missing directory instead of throwing", async () => {
      const report = await importRepo(path.join(repo, "nope"));
      expect(report.failures).toHaveLength(1);
    });
  });
});

describe("query", () => {
  beforeEach(() => {
    importProfileTree({
      tree: {
        people: [],
        employers: [node("employer", "Quillfeather Labs", { children: [node("project", "Tessellate POS"), node("skill", "Kafka")] })],
        other: [],
      },
    });
  });

  it("searches names and evidence", () => {
    const hits = searchCareerGraph("kafka");
    expect(hits[0]!.node.name).toBe("Kafka");
    expect(searchCareerGraph("")).toEqual([]);
  });

  it("answers direct, cross_knowledge or unknown, never absent", () => {
    expect(assessKnowledge("Kafka").status).toBe("direct");
    const unknown = assessKnowledge("COBOL");
    expect(unknown.status).toBe("unknown");
    expect(unknown.note).toMatch(/not evidence/);

    const fin = upsertCareerNode({ kind: "domain", name: "Financial services" });
    const pos = findCareerNode("project", "Tessellate POS")!;
    linkCareerNodes({ fromId: pos.id, toId: fin.id, relation: "cross_knowledge", rationale: "card-present payment flows" });
    const transfer = assessKnowledge("financial services");
    expect(transfer.status).toBe("cross_knowledge");
    expect(transfer.crossKnowledge[0]).toMatchObject({ from: { name: "Tessellate POS" }, rationale: "card-present payment flows" });
  });

  it("proposes cross-knowledge links without writing, and drops ones already confirmed", () => {
    const before = careerGraphStats();
    const proposals = proposeCrossKnowledge();
    expect(proposals.find((p) => p.fromName === "Tessellate POS")).toMatchObject({ domain: "Financial services", signals: ["pos"] });
    expect(careerGraphStats()).toEqual(before);
    const pos = findCareerNode("project", "Tessellate POS")!;
    const fin = upsertCareerNode({ kind: "domain", name: "Financial services" });
    linkCareerNodes({ fromId: pos.id, toId: fin.id, relation: "in_domain" });
    expect(proposeCrossKnowledge().find((p) => p.fromName === "Tessellate POS" && p.domain === "Financial services")).toBeUndefined();
  });
});

describe("deep dive", () => {
  it("asks project facets first, records answers with linked nodes, and does not re-ask skipped facets", () => {
    const employer = upsertCareerNode({ kind: "employer", name: "Quillfeather Labs" });
    const project = upsertCareerNode({ kind: "project", name: "Lantern Ledger" });
    const first = nextDeepDiveQuestions({ limit: 3 });
    expect(first.map((q) => [q.nodeId, q.facet])).toEqual([
      [project.id, "summary"],
      [project.id, "role"],
      [project.id, "architecture"],
    ]);

    recordDeepDiveAnswer({ nodeId: project.id, facet: "summary", answer: "A double-entry ledger for small co-ops.", source: "test" });
    expect(findCareerNode("project", "Lantern Ledger")!.summary).toBe("A double-entry ledger for small co-ops.");
    recordDeepDiveAnswer({ nodeId: project.id, facet: "role", skip: true, source: "test" });
    const result = recordDeepDiveAnswer({
      nodeId: project.id,
      facet: "stack",
      answer: "Spring Boot 1.5 on Java 8, later Spring Boot 3",
      skills: [{ name: "Spring Boot", version: "1.5", start: "2017", end: "2019" }, { name: "Spring Boot", version: "3.0" }, { name: "Java", version: "8" }],
      source: "test",
    });
    expect(result.created).toMatchObject({ skills: 3, versions: 3 });
    expect(listSkillVersions(findCareerNode("skill", "Spring Boot")!.id).map((v) => v.version)).toEqual(["1.5", "3.0"]);

    recordDeepDiveAnswer({
      nodeId: project.id,
      facet: "domain",
      answer: "Co-op accounting; the ledger work transfers to fintech",
      domains: [{ name: "Accounting" }, { name: "Financial services", transferable: true, rationale: "double-entry ledgers and reconciliation" }],
      source: "test",
    });
    expect(assessKnowledge("Financial services").status).toBe("cross_knowledge");
    recordDeepDiveAnswer({ nodeId: project.id, facet: "outcomes", answer: "Closing time dropped", outcomes: ["Month-end close from 5 days to 1"], source: "test" });
    recordDeepDiveAnswer({ nodeId: project.id, facet: "links", answer: "Live", links: [{ url: "https://lantern.example.test" }], source: "test" });

    const asked = nextDeepDiveQuestions({ nodeId: project.id, limit: 20 }).map((q) => q.facet);
    expect(asked).not.toContain("role");
    expect(asked).not.toContain("stack");
    expect(asked).toEqual(["architecture", "scale", "decisions", "dates"]);
    expect(nextDeepDiveQuestions({ nodeId: employer.id }).map((q) => q.facet)).toEqual(["role", "dates", "summary", "domain"]);
  });

  it("saves nothing when one part is invalid", () => {
    const project = upsertCareerNode({ kind: "project", name: "Lantern Ledger" });
    const before = careerGraphStats();
    expect(() =>
      recordDeepDiveAnswer({ nodeId: project.id, facet: "domain", answer: "x", domains: [{ name: "Healthcare", transferable: true }], source: "test" }),
    ).toThrow(/rationale/);
    expect(careerGraphStats()).toEqual(before);
    expect(nextDeepDiveQuestions({ nodeId: project.id, limit: 20 }).map((q) => q.facet)).toContain("domain");
    expect(() => recordDeepDiveAnswer({ nodeId: project.id, facet: "scale", source: "test" })).toThrow(/answer, or skip/);
  });
});
