// The live career interviewer (PANT-2019): gap map, topic suggestions (with
// draft blockers), multi-turn state, follow-ups, live graph writes, taking a
// turn back, topic switching and pause/resume. Every name here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  addCareerEvidence,
  findCareerNode,
  getCareerNode,
  getCareerNodeDetail,
  linkCareerNodes,
  listCareerEdges,
  listCareerEvidence,
  listCareerFacets,
  listSkillVersions,
  upsertCareerNode,
} from "../../store/career-graph.js";
import { getActiveInterviewSession, getInterviewSession, listInterviewTurns } from "../../store/career-interviews.js";
import { closeDb } from "../../store/db.js";
import { saveDraft } from "../../store/drafts.js";
import { recordScan } from "../../store/gigs.js";
import {
  buildGapMap,
  chooseFollowUp,
  completeCareerInterview,
  continueCareerInterview,
  getCareerInterview,
  hasMetric,
  listCareerInterviews,
  pauseCareerInterview,
  requirementHint,
  startCareerInterview,
  suggestInterviewTopics,
  switchCareerInterviewTopic,
} from "../live-interview.js";

let dataDir: string;
let savedXdg: string | undefined;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-live-interview-test-"));
  savedXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataDir;
});
afterEach(() => {
  closeDb();
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdg;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A project a repo crawl found: a summary from its README and two inferred skills, nobody confirmed any of it. */
function seedCrawledProject() {
  const project = upsertCareerNode({ kind: "project", name: "Tessellate", summary: "A POS terminal app for corner shops." });
  addCareerEvidence({ nodeId: project.id }, { sourceKind: "repo", source: "repo:tessellate", passage: "Tessellate is a POS terminal app for corner shops." });
  for (const name of ["Go", "Gin"]) {
    const skill = upsertCareerNode({ kind: "skill", name });
    const edge = linkCareerNodes({ fromId: project.id, toId: skill.id, relation: "uses_skill" });
    addCareerEvidence({ edgeId: edge.id }, { sourceKind: "repo", source: "repo:tessellate", passage: `go.mod requires ${name}` });
  }
  return project;
}

describe("helpers", () => {
  it("hasMetric ignores bare years", () => {
    expect(hasMetric("Shipped in 2021")).toBe(false);
    expect(hasMetric("Cut p99 latency by 40%")).toBe(true);
  });

  it("requirementHint pulls the technical words out of a flagged sentence", () => {
    expect(requirementHint("I have no direct experience with LangGraph.")).toBe("LangGraph");
    expect(requirementHint("I haven't worked with Spring Boot or C# yet")).toBe("Spring Boot, C#");
    expect(requirementHint("i have not done that kind of work")).toBeNull();
  });

  it("chooseFollowUp digs for a number, then why, and stops after two", () => {
    const node = { name: "Tessellate" };
    expect(chooseFollowUp(node, "outcomes", "Shops loved it", new Set(["gap"]))?.probe).toBe("metric");
    expect(chooseFollowUp(node, "decisions", "We switched to Postgres", new Set(["gap"]))?.probe).toBe("metric");
    expect(chooseFollowUp(node, "stack", "We went with Go", new Set(["gap"]))?.probe).toBe("why");
    expect(chooseFollowUp(node, "stack", "We went with Go because the team knew it", new Set(["gap"]))?.probe).toBe("comparison");
    expect(chooseFollowUp(node, "outcomes", "Shops loved it", new Set(["gap", "metric", "why"]))).toBeNull();
    expect(chooseFollowUp(node, "summary", "A POS app", new Set(["gap"]))).toBeNull();
  });
});

describe("gap map and topics", () => {
  it("lists unconfirmed inferences, missing numbers and skills with no version timeline", () => {
    const project = seedCrawledProject();
    const map = buildGapMap();
    const gaps = map.nodes.find((node) => node.nodeId === project.id)!;
    expect(gaps.unconfirmed).toEqual(expect.arrayContaining(["Go", "Gin"]));
    expect(gaps.unconfirmed[0]).toMatch(/^summary: /);
    expect(gaps.hasMetric).toBe(false);
    expect(gaps.missingFacets).toContain("outcomes");
    expect(gaps.sources).toEqual({ repo: 3 });
    const go = map.nodes.find((node) => node.name === "Go")!;
    expect(go.noVersions).toBe(true);
    // The project, with more to ask, ranks above its skills.
    expect(map.nodes[0]!.nodeId).toBe(project.id);
  });

  it("puts draft blockers flagged unverified-negative first, mapped to the node that names the requirement", () => {
    seedCrawledProject();
    const kafka = upsertCareerNode({ kind: "skill", name: "Kafka" });
    recordScan([{ sourceId: "board", gigs: [{ sourceId: "board", externalId: "7", title: "Streaming lead", url: "https://board.test/7", tier: "green" }] }]);
    saveDraft("board:7", {
      coverText: "I have not used Kafka in production.",
      answers: {},
      grounding: {
        evidenceIds: [],
        voiceIds: [],
        citations: [],
        warnings: [{ question: null, sentence: "I have not used Kafka in production.", reason: "unverified-negative" }],
      },
    });
    const topics = suggestInterviewTopics();
    expect(topics[0]).toMatchObject({ kind: "blocker", priority: "high", focusNodeIds: [kafka.id] });
    expect(topics[0]!.blocker).toMatchObject({ gigKey: "board:7", requirement: "Kafka" });
    expect(topics.some((topic) => topic.kind === "gap")).toBe(true);
  });
});

describe("a live interview", () => {
  it("opens with a grounded brief and a confirm question about what the crawl found", () => {
    const project = seedCrawledProject();
    const state = startCareerInterview({ nodeId: project.id, confirmation: "immediate" });
    expect(state.session).toMatchObject({ status: "active", focusNodeIds: [project.id], origin: "owner" });
    expect(state.brief!.text).toContain("Tessellate (project)");
    expect(state.brief!.text).toContain("3 repo facts");
    expect(state.brief!.text).toMatch(/unconfirmed: summary: .*Go; Gin/);
    expect(state.question).toMatchObject({ nodeId: project.id, facet: "summary", probe: "confirm" });
    expect(state.question!.text).toContain("A POS terminal app for corner shops.");
  });

  it("saves each answer to the graph as owner-confirmed, returns the diff, and follows up before moving on", () => {
    const project = seedCrawledProject();
    const { session } = startCareerInterview({ nodeId: project.id, confirmation: "immediate" });

    const summary = continueCareerInterview({ sessionId: session.id, answer: "Mostly, but it served 40 shops for a local co-op.",
      extracted: { summary: "A POS terminal app for 40 corner shops in Leeds, built for a local co-op." },
    });
    expect(summary.savedToGraph[0]).toMatch(/^Saved to graph: Tessellate: summary = /);
    expect(summary.savedToGraph).toContain("Saved to graph: project Tessellate summary updated");
    expect(getCareerNode(project.id)!.summary).toContain("40 corner shops");
    expect(summary.question).toMatchObject({ facet: "stack", probe: "confirm" });
    expect(summary.question!.text).toContain("Go, Gin");

    const stack = continueCareerInterview({
      sessionId: session.id,
      answer: "Yes, Go 1.22 and Gin. We went with Go over Node.",
      extracted: { skills: [{ name: "Go", version: "1.22", start: "2023" }, { name: "Gin" }, { name: "SQLite" }] },
    });
    expect(stack.savedToGraph).toEqual(
      expect.arrayContaining([
        "Saved to graph: confirmed Tessellate uses_skill Go",
        "Saved to graph: new skill SQLite",
        "Saved to graph: linked Tessellate uses_skill SQLite",
      ]),
    );
    expect(stack.savedToGraph.some((line) => /version Go 1\.22/.test(line))).toBe(true);
    // "went with" with no "because": ask why.
    expect(stack.question).toMatchObject({ facet: "stack", probe: "why" });
    const goEdge = listCareerEdges({ nodeId: project.id, relation: "uses_skill" }).find((edge) => edge.toId === findCareerNode("skill", "Go")!.id)!;
    expect(listCareerEvidence({ edgeId: goEdge.id }).some((item) => item.ownerConfirmed)).toBe(true);

    const why = continueCareerInterview({ sessionId: session.id, answer: "Because a single static binary was easy to ship to shop tablets." });
    // The follow-up is appended to the facet, not written over it.
    expect(listCareerFacets(project.id).find((facet) => facet.facet === "stack")!.value).toMatch(/Go over Node\.\nwhy: Because a single/);
    expect(why.question!.probe).toBe("comparison");

    const moved = continueCareerInterview({ sessionId: session.id, answer: "Rust was the other option.", moveOn: true });
    expect(moved.question).toMatchObject({ facet: "outcomes", probe: "gap" });

    const outcome = continueCareerInterview({ sessionId: session.id, answer: "Checkout went from 90 seconds to 20 seconds. Owners liked it." });
    expect(outcome.savedToGraph).toContain("Saved to graph: new outcome Checkout went from 90 seconds to 20 seconds.");
    // It has a number, so the next question is on the next thin spot.
    expect(outcome.question!.facet).toBe("scale");
    expect(buildGapMap({ nodeIds: [project.id] }).nodes[0]!.hasMetric).toBe(true);

    const turns = listInterviewTurns(session.id);
    expect(turns.filter((turn) => turn.role === "owner")).toHaveLength(5);
    expect(turns.at(-1)).toMatchObject({ role: "interviewer", facet: "scale" });
  });

  it("takes a turn back: removes what it created, restores what it replaced, and asks again", () => {
    const project = seedCrawledProject();
    const { session } = startCareerInterview({ nodeId: project.id, confirmation: "immediate" });
    continueCareerInterview({ sessionId: session.id, answer: "Right as written." });
    const wrong = continueCareerInterview({
      sessionId: session.id,
      answer: "Go and Echo, demo at https://tessellate.fly.dev",
      extracted: { skills: [{ name: "Go" }, { name: "Echo", version: "4" }] },
    });
    expect(wrong.savedToGraph).toEqual(expect.arrayContaining(["Saved to graph: new skill Echo", "Saved to graph: new deployment https://tessellate.fly.dev"]));
    const echo = findCareerNode("skill", "Echo")!;

    const fixed = continueCareerInterview({ sessionId: session.id, retractLast: true, answer: "Go and Gin.", extracted: { skills: [{ name: "Go" }, { name: "Gin" }] } });
    expect(fixed.retracted).toEqual(expect.arrayContaining(["unlinked Tessellate uses_skill Echo", "removed skill Echo"]));
    expect(findCareerNode("skill", "Echo")).toBeNull();
    expect(listSkillVersions(echo.id)).toEqual([]);
    expect(findCareerNode("deployment", "https://tessellate.fly.dev")).toBeNull();
    // Go existed before the interview: its edge and node stay, only the turn's evidence went.
    const go = findCareerNode("skill", "Go")!;
    expect(listCareerEdges({ nodeId: project.id, relation: "uses_skill" }).map((edge) => edge.toId)).toContain(go.id);
    const stack = listCareerFacets(project.id).find((facet) => facet.facet === "stack")!;
    expect(stack.value).toBe("Go and Gin.");
    const detail = getCareerNodeDetail(project.id)!;
    expect(detail.evidence.some((item) => item.passage.includes("Echo"))).toBe(false);
    expect(getCareerInterview(session.id).conversation.filter((turn) => turn.retractedAt)).toHaveLength(2);
  });

  it("retracting a summary confirmation puts the crawled summary back", () => {
    const project = seedCrawledProject();
    const { session } = startCareerInterview({ nodeId: project.id, confirmation: "immediate" });
    continueCareerInterview({ sessionId: session.id, answer: "No, a kiosk app.", extracted: { summary: "A kiosk app." } });
    expect(getCareerNode(project.id)!.summary).toBe("A kiosk app.");
    const undo = continueCareerInterview({ sessionId: session.id, retractLast: true });
    expect(undo.question).toMatchObject({ facet: "summary", probe: "confirm" });
    expect(getCareerNode(project.id)!.summary).toBe("A POS terminal app for corner shops.");
    expect(listCareerFacets(project.id).find((facet) => facet.facet === "summary")).toBeUndefined();
  });

  it("a plain confirmation keeps the crawled summary and confirms it", () => {
    const project = seedCrawledProject();
    const { session } = startCareerInterview({ nodeId: project.id, confirmation: "immediate" });
    const result = continueCareerInterview({ sessionId: session.id, answer: "Yes, that's right." });
    expect(getCareerNode(project.id)!.summary).toBe("A POS terminal app for corner shops.");
    expect(result.savedToGraph.some((line) => line.includes("summary updated"))).toBe(false);
    expect(buildGapMap({ nodeIds: [project.id] }).nodes[0]!.unconfirmed.some((item) => item.startsWith("summary"))).toBe(false);
  });

  it("a skip stops the question coming back and never writes a negative", () => {
    const project = seedCrawledProject();
    const { session } = startCareerInterview({ nodeId: project.id, confirmation: "immediate" });
    const result = continueCareerInterview({ sessionId: session.id, skip: true });
    expect(result.savedToGraph).toEqual(["Saved to graph: Tessellate: summary (skipped; won't be asked again)"]);
    expect(listCareerEvidence({ nodeId: project.id }).every((item) => !item.ownerConfirmed)).toBe(true);
    expect(result.question!.facet).toBe("stack");
  });

  it("a draft-blocker question saves nothing until the answer is attached to a node", () => {
    seedCrawledProject();
    recordScan([{ sourceId: "board", gigs: [{ sourceId: "board", externalId: "8", title: "AI lead", url: "https://board.test/8", tier: "green" }] }]);
    saveDraft("board:8", {
      coverText: "I have no experience with LangGraph.",
      answers: {},
      grounding: { evidenceIds: [], voiceIds: [], citations: [], warnings: [{ question: null, sentence: "I have no experience with LangGraph.", reason: "unverified-negative" }] },
    });
    const key = suggestInterviewTopics().find((topic) => topic.kind === "blocker")!.key;
    const state = startCareerInterview({ suggestionKey: key, origin: "agent", confirmation: "immediate" });
    expect(state.question).toMatchObject({ nodeId: null, facet: null });
    expect(state.question!.text).toContain("LangGraph");

    const loose = continueCareerInterview({ sessionId: state.session.id, answer: "I built an agent router with it." });
    expect(loose.savedToGraph).toEqual([]);
    expect(loose.note).toMatch(/attachTo/);
    expect(loose.question!.nodeId).toBeNull();

    const attached = continueCareerInterview({
      sessionId: state.session.id,
      answer: "I built an agent router with LangGraph at Corvid Labs.",
      attachTo: { kind: "project", name: "Agent router" },
      extracted: { skills: [{ name: "LangGraph" }], related: [{ kind: "employer", name: "Corvid Labs" }] },
    });
    const router = findCareerNode("project", "Agent router")!;
    expect(attached.savedToGraph).toEqual(
      expect.arrayContaining(["Saved to graph: linked Agent router uses_skill LangGraph", "Saved to graph: linked Agent router part_of Corvid Labs"]),
    );
    expect(getInterviewSession(state.session.id)!.focusNodeIds).toContain(router.id);
    // With a node in focus, the interview carries on into its thin spots.
    expect(attached.question!.nodeId).toBe(router.id);
  });
});

describe("switching, pausing and completing", () => {
  it("keeps one active interview, pauses on switch and resumes with the pending question", () => {
    const project = seedCrawledProject();
    const employer = upsertCareerNode({ kind: "employer", name: "Corvid Labs" });
    const first = startCareerInterview({ nodeId: project.id, confirmation: "immediate" });
    const pendingText = first.question!.text;

    const second = switchCareerInterviewTopic({ nodeId: employer.id, confirmation: "immediate" });
    expect(second.paused!.id).toBe(first.session.id);
    expect(getInterviewSession(first.session.id)!.status).toBe("paused");
    expect(getActiveInterviewSession()!.id).toBe(second.session.id);
    expect(second.question).toMatchObject({ nodeId: employer.id, facet: "role" });

    // The paused interview is offered first, then picked up where it stopped.
    expect(suggestInterviewTopics()[0]).toMatchObject({ kind: "resume", sessionId: first.session.id });
    const resumed = switchCareerInterviewTopic({ resumeSessionId: first.session.id });
    expect(resumed.question!.text).toBe(pendingText);
    expect(getInterviewSession(second.session.id)!.status).toBe("paused");
    expect(listInterviewTurns(first.session.id).filter((turn) => turn.role === "interviewer")).toHaveLength(1);

    // Answering a paused interview resumes it.
    pauseCareerInterview();
    expect(getActiveInterviewSession()).toBeNull();
    continueCareerInterview({ sessionId: second.session.id, answer: "Staff engineer, led a team of 6." });
    expect(getActiveInterviewSession()!.id).toBe(second.session.id);

    const listed = listCareerInterviews();
    expect(listed[0]).toMatchObject({ session: { id: second.session.id }, ownerTurns: 1 });
    expect(listed[0]!.graphChanges).toBeGreaterThan(0);
  });

  it("completes with everything saved and refuses to continue afterwards", () => {
    const project = seedCrawledProject();
    const { session } = startCareerInterview({ nodeId: project.id, confirmation: "immediate" });
    continueCareerInterview({ sessionId: session.id, answer: "Right as written." });
    const done = completeCareerInterview({ sessionId: session.id, note: "Stack next time" });
    expect(done.session).toMatchObject({ status: "completed", note: "Stack next time" });
    expect(done.savedToGraph[0]).toMatch(/Tessellate: summary/);
    expect(done.remainingGaps.nodes[0]!.missingFacets).toContain("stack");
    expect(() => continueCareerInterview({ sessionId: session.id, answer: "more" })).toThrow(/completed/);
    expect(listCareerInterviews({ status: "completed" })[0]!.pendingQuestion).toBeNull();
  });

  it("a free-text topic with no match still opens, asking where the owner used it", () => {
    seedCrawledProject();
    const state = startCareerInterview({ topic: "Terraform" });
    expect(state.session.focusNodeIds).toEqual([]);
    expect(state.question).toMatchObject({ nodeId: null });
    expect(state.question!.text).toContain("Terraform");
  });
});
