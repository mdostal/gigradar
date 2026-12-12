// The adaptive career interview (PANT-2179) end to end: an early-career and
// a veteran flow through chapters planned for their depth, staged proposals
// confirmed or rejected by the owner, voice transcripts with spoken controls,
// and taking a staged turn back. Every name here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  addCareerEvidence,
  findCareerNode,
  getCareerNode,
  linkCareerNodes,
  listCareerEvidence,
  upsertCareerNode,
} from "../../store/career-graph.js";
import { listInterviewTurns } from "../../store/career-interviews.js";
import { closeDb } from "../../store/db.js";
import {
  completeCareerInterview,
  continueCareerInterview,
  decideInterviewProposals,
  getCareerInterview,
  startCareerInterview,
} from "../live-interview.js";

let dataDir: string;
let savedXdg: string | undefined;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-adaptive-interview-test-"));
  savedXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataDir;
});
afterEach(() => {
  closeDb();
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdg;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function seedGraduate() {
  const degree = upsertCareerNode({ kind: "education", name: "BSc Computer Science, Northfield University", validFrom: "2022-09", validTo: "2026-06" });
  const course = upsertCareerNode({ kind: "coursework", name: "Distributed Systems (CS 4410)" });
  addCareerEvidence({ nodeId: course.id }, { sourceKind: "document", source: "transcript.pdf", passage: "CS 4410 Distributed Systems, A" });
  return { degree, course };
}

function seedVeteran() {
  const employer = upsertCareerNode({ kind: "employer", name: "Halyard Systems", validFrom: "2009-03" });
  const role = upsertCareerNode({ kind: "role", name: "Principal Engineer, Halyard Systems", validFrom: "2009-03" });
  linkCareerNodes({ fromId: role.id, toId: employer.id, relation: "role_at" });
  const project = upsertCareerNode({ kind: "project", name: "Ledgerline", summary: "The payments ledger." });
  linkCareerNodes({ fromId: project.id, toId: employer.id, relation: "part_of" });
  addCareerEvidence({ nodeId: project.id }, { sourceKind: "document", source: "resume.pdf", passage: "Led Ledgerline, the payments ledger." });
  return { employer, role, project };
}

describe("the adaptive interview", () => {
  it("runs an early-career interview: coursework first, a capstone attached from the open prompt, proposals confirmed in a batch", () => {
    const { course } = seedGraduate();
    const state = startCareerInterview({ depthProfile: "auto" });
    expect(state.depth!.profile).toBe("early_career");
    expect(state.session.depthProfile).toBe("early_career");
    expect(state.session.confirmation).toBe("staged");
    expect(state.session.chapters.map((chapter) => chapter.key)).toEqual(["coursework", "capstone", "internships"]);
    expect(state.chapter).toMatchObject({ key: "coursework", index: 1, asked: 1 });
    expect(state.question!.chapter).toBe("coursework");
    expect(state.question!.text).toMatch(/^\S.*\?/);
    const sessionId = state.session.id;

    const first = continueCareerInterview({
      sessionId,
      nodeId: course.id,
      answer: "We built a Raft key-value store in Go. It survived 3 node failures in the final test.",
      extracted: { skills: [{ name: "Go" }], claims: ["Built a Raft key-value store"] },
    });
    // The owner's own words are saved and confirmed at once; what the agent read out of them waits.
    expect(first.savedToGraph).toContain(`Saved to graph: your words kept as confirmed evidence on ${course.name}`);
    expect(first.proposals.map((proposal) => proposal.label)).toEqual([
      `${course.name} uses skill Go`,
      `claim on ${course.name}: "Built a Raft key-value store"`,
    ]);
    const go = findCareerNode("skill", "Go")!;
    expect(go.confirmationState).toBe("proposed");
    expect(go.evidenceRefs).toContain(`interview:${sessionId}`);
    expect(listCareerEvidence({ nodeId: course.id }).some((item) => item.sourceKind === "owner" && item.ownerConfirmed)).toBe(true);
    expect(listCareerEvidence({ nodeId: course.id }).find((item) => item.passage === "Built a Raft key-value store")).toMatchObject({ ownerConfirmed: false, stance: "unclear" });

    // Skip to the capstone chapter: no project yet, so it opens with its open prompt.
    const skipped = continueCareerInterview({ sessionId, control: "skip_chapter" });
    expect(skipped.control).toBe("skip_chapter");
    expect(skipped.session.chapters[0]!.status).toBe("skipped");
    expect(skipped.question).toMatchObject({ nodeId: null, probe: "chapter", chapter: "capstone" });

    const capstone = continueCareerInterview({
      sessionId,
      attachTo: { kind: "project", name: "Wayfinder" },
      answer: "My capstone, Wayfinder, routed campus shuttles. It cut average wait times by 4 minutes.",
      extracted: { skills: [{ name: "Python" }] },
    });
    const wayfinder = findCareerNode("project", "Wayfinder")!;
    expect(wayfinder.confirmationState).toBe("proposed");
    expect(capstone.proposals.map((proposal) => proposal.label)).toEqual([
      "add project Wayfinder",
      "Wayfinder uses skill Python",
    ]);
    expect(capstone.session.chapters[1]!.nodeIds).toContain(wayfinder.id);
    expect(capstone.question!.chapter).toBe("capstone");
    expect(capstone.question!.nodeId).toBe(wayfinder.id);
    expect(capstone.pendingProposals).toHaveLength(4);

    const decided = decideInterviewProposals({ sessionId, confirm: "all" });
    expect(decided.confirmed).toHaveLength(4);
    expect(decided.pending).toEqual([]);
    expect(getCareerNode(wayfinder.id)!.confirmationState).toBe("owner_confirmed");
    expect(findCareerNode("skill", "Go")!.confirmationState).toBe("owner_confirmed");
    expect(listCareerEvidence({ nodeId: course.id }).find((item) => item.passage === "Built a Raft key-value store")).toMatchObject({ ownerConfirmed: true, stance: "affirms" });

    // A spoken "wrap up" ends it.
    const wrapped = continueCareerInterview({ sessionId, transcript: "Um, it, it used Dijkstra over the shuttle graph. OK, let's wrap up." });
    expect(wrapped.control).toBe("wrap_up");
    expect(wrapped.voice!.removed).toBeGreaterThan(0);
    expect(wrapped.completed!.session.status).toBe("completed");
    expect(wrapped.session.modality).toBe("mixed");
    expect(wrapped.question).toBeNull();
    expect(wrapped.completed!.confirmed).toHaveLength(4);
  });

  it("runs a veteran interview: an era per company, voice answers, a rejected proposal removed, a staged turn taken back", () => {
    const { employer, project } = seedVeteran();
    const state = startCareerInterview({ depthProfile: "auto", modality: "voice" });
    expect(state.depth!.profile).toBe("staff_exec");
    const keys = state.session.chapters.map((chapter) => chapter.key);
    expect(keys[0]).toBe(`era:${employer.id}`);
    expect(keys).toEqual(expect.arrayContaining(["flagship", "leadership", "incidents", "boundaries"]));
    expect(state.question!.chapter).toBe(`era:${employer.id}`);
    expect(state.question!.text.startsWith("Your time at Halyard Systems")).toBe(true);
    const sessionId = state.session.id;

    const voiced = continueCareerInterview({
      sessionId,
      nodeId: project.id,
      transcript: "So, um, Ledgerline settled 40,000 payments a second at peak. We we moved it off Oracle onto Postgres.",
      extracted: { outcomes: ["Settled 40,000 payments a second at peak"], skills: [{ name: "PostgreSQL" }] },
    });
    expect(voiced.voice!.removed).toBeGreaterThan(0);
    expect(listInterviewTurns(sessionId).find((turn) => turn.id === voiced.ownerTurnId)).toMatchObject({ modality: "voice" });
    expect(voiced.session.modality).toBe("voice");
    const outcome = voiced.proposals.find((proposal) => proposal.label.includes("achieved"))!;
    const postgres = voiced.proposals.find((proposal) => proposal.label.includes("PostgreSQL"))!;

    // The owner rejects the skill (it was the team's, not theirs): the staged node and edge go.
    const decided = decideInterviewProposals({ sessionId, confirm: [outcome.id], reject: [postgres.id] });
    expect(decided.rejected.map((item) => item.status)).toEqual(["rejected"]);
    expect(findCareerNode("skill", "PostgreSQL")).toBeNull();
    expect(findCareerNode("outcome", "Settled 40,000 payments a second at peak")!.confirmationState).toBe("owner_confirmed");
    expect(() => decideInterviewProposals({ sessionId, reject: [postgres.id] })).toThrow(/already rejected/);

    // A typed answer with staged facts, then taken back: its proposals are withdrawn too.
    const typed = continueCareerInterview({ sessionId, answer: "I ran a team of 14.", extracted: { claims: ["Managed 14 engineers"] } });
    expect(typed.session.modality).toBe("mixed");
    const undone = continueCareerInterview({ sessionId, retractLast: true });
    expect(undone.retracted).toEqual(expect.arrayContaining([expect.stringContaining("withdrew proposal")]));
    expect(getCareerInterview(sessionId).proposals.filter((proposal) => proposal.status === "proposed")).toEqual([]);

    const skipped = continueCareerInterview({ sessionId, control: "skip_chapter" });
    expect(skipped.session.chapters[0]!.status).toBe("skipped");
    expect(skipped.question!.chapter).not.toBe(`era:${employer.id}`);

    const done = completeCareerInterview({ sessionId, note: "Leadership next" });
    expect(done.session.status).toBe("completed");
    expect(done.confirmed).toEqual([`Ledgerline achieved "Settled 40,000 payments a second at peak"`]);
  });

  it("gates confirmation: staged rows stay proposed, decisions are validated, and an immediate interview saves owner-confirmed", () => {
    const { course } = seedGraduate();
    const { session } = startCareerInterview({ depthProfile: "early_career" });
    const turn = continueCareerInterview({ sessionId: session.id, nodeId: course.id, answer: "Mostly Rust.", extracted: { skills: [{ name: "Rust" }] } });
    const [proposal] = turn.proposals;
    expect(findCareerNode("skill", "Rust")!.confirmationState).toBe("proposed");
    expect(() => decideInterviewProposals({ sessionId: session.id, confirm: [proposal!.id], reject: [proposal!.id] })).toThrow(/both confirmed and rejected/);
    expect(() => decideInterviewProposals({ sessionId: session.id, confirm: [9999] })).toThrow(/No proposal 9999/);
    expect(() => decideInterviewProposals({ sessionId: session.id })).toThrow(/confirm or reject/);

    // Completing leaves undecided proposals pending (and proposed in the graph); they can still be decided later.
    const done = completeCareerInterview({ sessionId: session.id });
    expect(done.pendingProposals.map((item) => item.id)).toEqual([proposal!.id]);
    decideInterviewProposals({ sessionId: session.id, confirm: "all" });
    expect(findCareerNode("skill", "Rust")!.confirmationState).toBe("owner_confirmed");

    // Immediate mode: what the agent extracted is saved owner-confirmed with interview provenance.
    const immediate = startCareerInterview({ depthProfile: "early_career", confirmation: "immediate" });
    const saved = continueCareerInterview({ sessionId: immediate.session.id, nodeId: course.id, answer: "And Elixir.", extracted: { skills: [{ name: "Elixir" }] } });
    expect(saved.proposals).toEqual([]);
    const elixir = findCareerNode("skill", "Elixir")!;
    expect(elixir.confirmationState).toBe("owner_confirmed");
    expect(elixir.evidenceRefs).toContain(`interview:${immediate.session.id}`);
  });

  it("confirms a skill's freshness only when the owner confirms it", () => {
    const skill = upsertCareerNode({ kind: "skill", name: "COBOL", lastPracticedAt: "2012-01-01" });
    const { session } = startCareerInterview({ depthProfile: "staff_exec" });
    const turn = continueCareerInterview({
      sessionId: session.id,
      nodeId: skill.id,
      answer: "I still maintain a COBOL batch job, last touched it in March.",
      extracted: { lastPracticedAt: "2026-03", fluencyTier: "working" },
    });
    expect(turn.proposals.map((proposal) => proposal.label)).toEqual(["COBOL: last used 2026-03, fluency working"]);
    expect(getCareerNode(skill.id)!.lastPracticedAt).toBe("2012-01-01");
    decideInterviewProposals({ sessionId: session.id, confirm: "all" });
    expect(getCareerNode(skill.id)).toMatchObject({ lastPracticedAt: "2026-03", fluencyTier: "working", confirmationState: "owner_confirmed" });
  });

  it("runs the web page's early-career flow on an empty graph: named answers staged, confirmed, then wrapped up after the last chapter", () => {
    // Only what /profile/interview sends: an answer or a transcript, attachTo for a question with no node, and controls.
    const state = startCareerInterview({ depthProfile: "early_career", origin: "owner" });
    const sessionId = state.session.id;
    expect(state.question).toMatchObject({ nodeId: null, probe: "chapter", chapter: "coursework" });
    expect(state.chapter!.attachKind).toBe("coursework");

    const unnamed = continueCareerInterview({ sessionId, answer: "Data structures, mostly." });
    expect(unnamed.note).toMatch(/attachTo/);
    expect(unnamed.proposals).toEqual([]);

    const named = continueCareerInterview({
      sessionId,
      attachTo: { kind: "coursework", name: "Data Structures (CS 201)" },
      transcript: "Um, so in Data Structures I built a hash map from scratch in C, uh, it passed every grading test.",
    });
    const course = findCareerNode("coursework", "Data Structures (CS 201)")!;
    expect(course.confirmationState).toBe("proposed");
    expect(course.evidenceRefs).toContain(`interview:${sessionId}`);
    expect(named.proposals.map((proposal) => proposal.label)).toEqual(["add coursework Data Structures (CS 201)"]);
    expect(listCareerEvidence({ nodeId: course.id }).some((item) => item.sourceKind === "owner" && item.ownerConfirmed)).toBe(true);

    decideInterviewProposals({ sessionId, confirm: "all" });
    expect(getCareerNode(course.id)!.confirmationState).toBe("owner_confirmed");

    // Keep going until every chapter is spent; past the last one, keep going and skip no longer throw.
    let turn = named;
    for (let i = 0; i < 40 && turn.question; i++) turn = continueCareerInterview({ sessionId, control: "keep_going" });
    expect(turn.question).toBeNull();
    const after = continueCareerInterview({ sessionId, control: "keep_going" });
    expect(after.question).toBeNull();
    expect(after.note).toMatch(/Wrap up/);
    expect(continueCareerInterview({ sessionId, control: "skip_chapter" }).question).toBeNull();

    const wrapped = continueCareerInterview({ sessionId, control: "wrap_up" });
    expect(wrapped.completed!.session.status).toBe("completed");
    expect(wrapped.completed!.confirmed).toEqual(["add coursework Data Structures (CS 201)"]);
    expect(wrapped.note).toBe("Wrapped up.");
  });

  it("refuses to mix the whole-career interview with a topic, and a transcript with an answer", () => {
    seedGraduate();
    expect(() => startCareerInterview({ depthProfile: "auto", nodeId: 1 })).toThrow(/drop nodeId/);
    const { session } = startCareerInterview({ depthProfile: "auto" });
    expect(() => continueCareerInterview({ sessionId: session.id, answer: "a", transcript: "b" })).toThrow(/not both/);
  });
});
