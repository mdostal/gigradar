// Career interviews over a conversation engine (PANT-3926): a stand-in
// engine plays the owner's side of a voice call, no live calls are made.
// Every name here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  addCareerEvidence,
  findCareerNode,
  getCareerNode,
  linkCareerNodes,
  listCareerEdges,
  listCareerEvidence,
  listCareerFacets,
  upsertCareerNode,
} from "../../store/career-graph.js";
import { getInterviewSession, listInterviewProposals, listInterviewTurns } from "../../store/career-interviews.js";
import { closeDb } from "../../store/db.js";
import {
  createTextConversationEngine,
  getConversationEngine,
  registerConversationEngine,
  runCareerInterviewCall,
  unregisterConversationEngine,
  type ConversationEngine,
  type ConversationReply,
  type ConversationTurn,
} from "../conversation.js";
import { continueCareerInterview, startCareerInterview } from "../live-interview.js";

let dataDir: string;
let savedXdg: string | undefined;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-conversation-test-"));
  savedXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataDir;
});
afterEach(() => {
  for (const id of ["stand-in-voice", "stand-in-voice-2"]) unregisterConversationEngine(id);
  closeDb();
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdg;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A project a repo crawl found: a summary and two inferred skills, nobody confirmed any of it. */
function seedCrawledProject() {
  const project = upsertCareerNode({ kind: "project", name: "Lanternfish", summary: "A booking app for ferry operators." });
  addCareerEvidence({ nodeId: project.id }, { sourceKind: "repo", source: "repo:lanternfish", passage: "Lanternfish is a booking app for ferry operators." });
  for (const name of ["Elixir", "Phoenix"]) {
    const skill = upsertCareerNode({ kind: "skill", name });
    const edge = linkCareerNodes({ fromId: project.id, toId: skill.id, relation: "uses_skill" });
    addCareerEvidence({ edgeId: edge.id }, { sourceKind: "repo", source: "repo:lanternfish", passage: `mix.exs requires ${name}` });
  }
  return project;
}

/** A stand-in voice engine: answers from a script keyed by what is asked, and records every question. */
function scriptedEngine(script: (turn: ConversationTurn, index: number) => ConversationReply, id = "stand-in-voice") {
  const asked: ConversationTurn[] = [];
  const said: string[] = [];
  const engine: ConversationEngine & { asked: ConversationTurn[]; said: string[]; opened: boolean[] } = {
    id,
    modality: "voice",
    asked,
    said,
    opened: [],
    open(call) {
      engine.opened.push(call.resumed);
    },
    ask(turn) {
      asked.push(turn);
      return script(turn, asked.length - 1);
    },
    say(text) {
      said.push(text);
    },
  };
  return engine;
}

describe("a spoken interview about one project", () => {
  it("saves what the owner said, and what the engine read out of it as proposed facts linked to the project", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine((turn) => {
      if (turn.question.facet === "summary") return { kind: "answer", text: "Um, yes, that's right, uh, for three island ferry companies." };
      if (turn.question.facet === "stack") {
        return { kind: "answer", text: "Elixir and Phoenix, and Postgres 14.", extracted: { skills: [{ name: "Postgres", version: "14" }] }, moveOn: true };
      }
      if (turn.question.facet === "outcomes") {
        return { kind: "answer", text: "Online bookings went from 10% to 65% in a year.", extracted: { outcomes: ["Online bookings from 10% to 65% in a year"] }, moveOn: true };
      }
      return { kind: "control", control: "wrap_up" };
    });

    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });

    expect(outcome).toMatchObject({ status: "completed", reason: "wrap_up" });
    expect(engine.opened).toEqual([false]);
    expect(engine.asked[0]!.question).toMatchObject({ nodeId: project.id, facet: "summary", probe: "confirm" });
    // The owner's words are kept as confirmed evidence, fillers dropped.
    const owned = listCareerEvidence({ nodeId: project.id }).filter((item) => item.ownerConfirmed);
    expect(owned.map((item) => item.passage).join("\n")).toContain("yes, that's right, for three island ferry companies.");
    // The extracted facts are proposals, written `proposed`, linked to the project.
    const postgres = findCareerNode("skill", "Postgres")!;
    expect(postgres.confirmationState).toBe("proposed");
    const usesPostgres = listCareerEdges({ nodeId: project.id, relation: "uses_skill" }).find((edge) => edge.toId === postgres.id)!;
    expect(usesPostgres.confirmationState).toBe("proposed");
    const achieved = listCareerEdges({ nodeId: project.id, relation: "achieved" });
    expect(achieved).toHaveLength(1);
    expect(getCareerNode(achieved[0]!.toId)!.confirmationState).toBe("proposed");
    expect(outcome.pendingProposals.map((proposal) => proposal.status)).toEqual(outcome.pendingProposals.map(() => "proposed"));
    expect(outcome.pendingProposals.length).toBeGreaterThanOrEqual(2);
    expect(engine.said.join("\n")).toMatch(/To confirm: .*Postgres/);
    // Nothing the engine extracted became owner_confirmed.
    expect(listInterviewProposals(outcome.sessionId, { status: "confirmed" })).toEqual([]);
    expect(getInterviewSession(outcome.sessionId)!.modality).toBe("voice");
  });

  it("passes the owner's confirmation through: confirmed facts become owner_confirmed", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine((turn, i) => {
      if (i === 0) return { kind: "answer", text: "Yes.", moveOn: true };
      if (turn.question.facet === "stack") return { kind: "answer", text: "Also Redis 7.", extracted: { skills: [{ name: "Redis", version: "7" }] }, moveOn: true };
      const redis = turn.pendingProposals.find((proposal) => proposal.label.includes("Redis"));
      return { kind: "answer", text: "Yes, Redis is right. Skip the rest.", confirm: redis ? [redis.id] : undefined, moveOn: true };
    });
    await runCareerInterviewCall({ engine, nodeId: project.id, maxReplies: 3 });
    expect(findCareerNode("skill", "Redis")!.confirmationState).toBe("owner_confirmed");
  });
});

describe("what is on file", () => {
  it("never asks again a fact the owner confirmed", async () => {
    const project = upsertCareerNode({ kind: "project", name: "Kelpwatch", summary: "Sensor dashboards for seaweed farms.", confirmationState: "owner_confirmed" });
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "owner", source: "owner:earlier", passage: "Kelpwatch: sensor dashboards for seaweed farms.", ownerConfirmed: true });
    const rust = upsertCareerNode({ kind: "skill", name: "Rust" });
    const edge = linkCareerNodes({ fromId: project.id, toId: rust.id, relation: "uses_skill" });
    addCareerEvidence({ edgeId: edge.id }, { sourceKind: "owner", source: "owner:earlier", passage: "Kelpwatch is written in Rust.", ownerConfirmed: true });

    const engine = scriptedEngine(() => ({ kind: "skip" }));
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });

    expect(outcome.status).toBe("completed");
    const texts = engine.asked.map((turn) => turn.question.text);
    expect(engine.asked.map((turn) => turn.question.facet)).not.toContain("summary");
    expect(texts.join("\n")).not.toContain("Sensor dashboards for seaweed farms.");
    expect(engine.asked.some((turn) => turn.question.probe === "confirm")).toBe(false);
    // The stack question names Rust as on file and asks only for what is missing.
    expect(texts.find((text) => text.includes("Rust"))).toMatch(/You've confirmed Rust on Kelpwatch\. Anything else/);
  });

  it("asks conflicting facts as a choice, saves the pick, and does not ask again", async () => {
    const project = upsertCareerNode({ kind: "project", name: "Driftnet", attributes: { dateVariants: ["2019-03 – 2020-06", "2019-03 – 2021-01"] } });
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "document", source: "doc:cv", passage: "Driftnet, 2019 to 2020." });

    const engine = scriptedEngine((turn) =>
      turn.choices?.length ? { kind: "answer", text: "", choice: turn.choices[1]! } : { kind: "control", control: "wrap_up" },
    );
    await runCareerInterviewCall({ engine, nodeId: project.id });

    const first = engine.asked[0]!;
    expect(first.question).toMatchObject({ probe: "ambiguity", facet: "dates", nodeId: project.id });
    expect(first.choices).toEqual(["2019-03 – 2020-06", "2019-03 – 2021-01"]);
    expect(first.question.text).toContain("2019-03 – 2020-06 or 2019-03 – 2021-01");
    expect(listCareerFacets(project.id).find((facet) => facet.facet === "dates")).toMatchObject({ status: "answered", value: "2019-03 – 2021-01" });
    expect(engine.asked.filter((turn) => turn.question.probe === "ambiguity")).toHaveLength(1);

    // A new call on the project does not bring the settled conflict back.
    const again = scriptedEngine(() => ({ kind: "control", control: "wrap_up" }), "stand-in-voice-2");
    await runCareerInterviewCall({ engine: again, nodeId: project.id });
    expect(again.asked.map((turn) => turn.question.probe)).not.toContain("ambiguity");
  });

  it("asks an answer of the owner's that disputes a source as a choice between the two", () => {
    const project = upsertCareerNode({ kind: "project", name: "Saltmarsh" });
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "document", source: "doc:cv", passage: "Led a team of 12 on Saltmarsh." });
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "answer", source: "answer:old", passage: "I was one of 4 engineers on Saltmarsh.", stance: "denies" });
    const state = startCareerInterview({ nodeId: project.id });
    expect(state.question).toMatchObject({ probe: "ambiguity", facet: null });
    expect(state.question!.choices).toEqual(["Led a team of 12 on Saltmarsh.", "I was one of 4 engineers on Saltmarsh."]);
    // Asked once per interview.
    const next = continueCareerInterview({ sessionId: state.session.id, answer: "One of 4; I led two of them." });
    expect(next.question?.probe).not.toBe("ambiguity");
  });
});

describe("hanging up", () => {
  it("loses nothing already said, and the next call picks up at the same question", async () => {
    const project = seedCrawledProject();
    const first = scriptedEngine((turn, i) => {
      if (i === 0) return { kind: "answer", text: "Yes, that's right.", moveOn: true };
      return { kind: "hangup", text: "We had about 40 ferries on it, then the line dropped", extracted: { claims: ["About 40 ferries used it"] } };
    });
    const dropped = await runCareerInterviewCall({ engine: first, nodeId: project.id });

    expect(dropped).toMatchObject({ status: "paused", reason: "hangup", replies: 2 });
    const session = getInterviewSession(dropped.sessionId)!;
    expect(session.status).toBe("paused");
    const ownerTurns = listInterviewTurns(session.id).filter((turn) => turn.role === "owner");
    expect(ownerTurns.map((turn) => turn.text)).toEqual(["Yes, that's right.", "We had about 40 ferries on it, then the line dropped"]);
    expect(listCareerEvidence({ nodeId: project.id }).some((item) => item.passage.includes("40 ferries") && item.ownerConfirmed)).toBe(true);
    expect(dropped.pendingProposals.some((proposal) => proposal.label.includes("40 ferries"))).toBe(true);
    expect(dropped.nextQuestion).not.toBeNull();

    const second = scriptedEngine(() => ({ kind: "hangup" }), "stand-in-voice-2");
    const resumed = await runCareerInterviewCall({ engine: second, nodeId: project.id });
    expect(second.opened).toEqual([true]);
    expect(resumed.sessionId).toBe(dropped.sessionId);
    expect(second.asked[0]!.question.text).toBe(dropped.nextQuestion!.text);
    expect(second.asked[0]!.pendingProposals.length).toBe(dropped.pendingProposals.length);
    // A hang-up with nothing said changes nothing.
    expect(listInterviewTurns(session.id).filter((turn) => turn.role === "owner")).toHaveLength(2);
  });

  it("treats an engine that fails mid-call as a dropped call", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine((_, i) => {
      if (i === 0) return { kind: "answer", text: "Yes.", moveOn: true };
      throw new Error("audio stream closed");
    });
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });
    expect(outcome).toMatchObject({ status: "paused", reason: "engine_error", error: "audio stream closed", replies: 1 });
    expect(getInterviewSession(outcome.sessionId)!.status).toBe("paused");
    expect(listCareerFacets(project.id).find((facet) => facet.facet === "summary")?.status).toBe("answered");
  });
});

describe("by text, with no voice engine installed", () => {
  it("has no default engine, says how to run it by text, and runs the same interview typed", async () => {
    const project = seedCrawledProject();
    expect(getConversationEngine()).toBeNull();
    await expect(runCareerInterviewCall({ nodeId: project.id })).rejects.toThrow(/createTextConversationEngine/);

    const lines = ["Yes, for three island ferry companies.", "/skip", "Bookings went up 40% in a year.", "/wrap"];
    const prompts: string[] = [];
    const output: string[] = [];
    const engine = createTextConversationEngine({
      read: async (prompt) => {
        prompts.push(prompt);
        return lines.shift() ?? null;
      },
      write: (text) => output.push(text),
    });
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });

    expect(outcome).toMatchObject({ status: "completed", reason: "wrap_up" });
    expect(output[0]).toContain("Interview: Lanternfish (project)");
    expect(prompts[0]).toContain("A booking app for ferry operators.");
    const session = getInterviewSession(outcome.sessionId)!;
    expect(session.modality).toBe("text");
    const owner = listInterviewTurns(session.id).filter((turn) => turn.role === "owner").map((turn) => turn.text);
    expect(owner[0]).toBe("Yes, for three island ferry companies.");
    expect(owner).toContain("(skip)");
    expect(owner).toContain("Bookings went up 40% in a year.");
  });

  it("picks a conflict's reading by its number, and a closed input pauses like a hang-up", async () => {
    const project = upsertCareerNode({ kind: "project", name: "Tidepool", attributes: { dateVariants: ["2016 – 2018", "2017 – 2018"] } });
    const lines = ["2"];
    const prompts: string[] = [];
    const engine = createTextConversationEngine({
      read: async (prompt) => {
        prompts.push(prompt);
        return lines.shift() ?? null;
      },
      write: () => {},
    });
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });
    expect(prompts[0]).toContain("  2. 2017 – 2018");
    expect(listCareerFacets(project.id).find((facet) => facet.facet === "dates")?.value).toBe("2017 – 2018");
    expect(outcome).toMatchObject({ status: "paused", reason: "hangup" });
  });

  it("runs a registered voice engine by id, and the first voice engine by default", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine(() => ({ kind: "control", control: "wrap_up" }));
    registerConversationEngine(engine);
    expect(getConversationEngine()).toBe(engine);
    const outcome = await runCareerInterviewCall({ engine: "stand-in-voice", nodeId: project.id });
    expect(outcome.status).toBe("completed");
    await expect(runCareerInterviewCall({ engine: "nobody", nodeId: project.id })).rejects.toThrow(/No conversation engine registered as "nobody"/);
  });
});

describe("a call that does not go to plan", () => {
  it("asks again after a reply of only fillers, and pauses when nothing moves the question on", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine(() => ({ kind: "answer", text: "Um, uh, hmm." }));
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });
    expect(outcome).toMatchObject({ status: "paused", reason: "no_progress", replies: 0 });
    expect(new Set(engine.asked.map((turn) => turn.question.text)).size).toBe(1);
    expect(engine.asked.length).toBe(3);
    expect(getInterviewSession(outcome.sessionId)!.status).toBe("paused");
    expect(listInterviewTurns(outcome.sessionId).filter((turn) => turn.role === "owner")).toEqual([]);
  });

  it("moves on when the owner says keep going, so a call of controls ends", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine(() => ({ kind: "control", control: "keep_going" }));
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });
    expect(outcome).toMatchObject({ status: "completed", reason: "covered" });
    const facets = engine.asked.map((turn) => turn.question.facet);
    expect(new Set(facets).size).toBe(facets.length);
  });

  it("pauses a reply the interview refuses instead of throwing, keeping what came before", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine((_, i) => (i === 0 ? { kind: "answer", text: "Yes.", moveOn: true } : { kind: "answer", text: "It did.", confirm: [999] }));
    const closed: string[] = [];
    engine.close = (outcome) => {
      closed.push(outcome.reason);
    };
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });
    expect(outcome).toMatchObject({ status: "paused", reason: "engine_error", replies: 1 });
    expect(closed).toEqual(["engine_error"]);
    expect(getInterviewSession(outcome.sessionId)!.status).toBe("paused");
    expect(listCareerFacets(project.id).find((facet) => facet.facet === "summary")?.status).toBe("answered");
  });

  it("stops at maxReplies, and the next call resumes at that question", async () => {
    const project = seedCrawledProject();
    const first = scriptedEngine(() => ({ kind: "answer", text: "Yes, that's right.", moveOn: true }));
    const stopped = await runCareerInterviewCall({ engine: first, nodeId: project.id, maxReplies: 1 });
    expect(stopped).toMatchObject({ status: "paused", reason: "question_limit", replies: 1 });
    const second = scriptedEngine(() => ({ kind: "hangup" }), "stand-in-voice-2");
    await runCareerInterviewCall({ engine: second, resumeSessionId: stopped.sessionId });
    expect(second.asked[0]!.question.text).toBe(stopped.nextQuestion!.text);
  });

  it("reports a hang-up whose last words wrap up as completed", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine(() => ({ kind: "hangup", text: "Yes, for ferries. That's all for today." }));
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });
    expect(outcome).toMatchObject({ status: "completed", reason: "wrap_up" });
    expect(getInterviewSession(outcome.sessionId)!.status).toBe("completed");
  });

  it("keeps the outcome when the engine fails to close", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine(() => ({ kind: "hangup" }));
    engine.close = () => {
      throw new Error("socket gone");
    };
    const outcome = await runCareerInterviewCall({ engine, nodeId: project.id });
    expect(outcome).toMatchObject({ status: "paused", reason: "hangup", error: "socket gone" });
  });
});

describe("settled on file across calls", () => {
  it("does not ask again a source-vs-answer conflict the owner answered, until a new doubt comes in", async () => {
    const project = upsertCareerNode({ kind: "project", name: "Saltmarsh" });
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "document", source: "doc:cv", passage: "Led a team of 12 on Saltmarsh." });
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "answer", source: "answer:old", passage: "I was one of 4 engineers on Saltmarsh.", stance: "denies" });
    const first = scriptedEngine((turn) =>
      turn.question.probe === "ambiguity" ? { kind: "answer", text: "One of 4; I led two of them." } : { kind: "control", control: "wrap_up" },
    );
    await runCareerInterviewCall({ engine: first, nodeId: project.id });
    expect(first.asked[0]!.question.probe).toBe("ambiguity");

    const second = scriptedEngine(() => ({ kind: "control", control: "wrap_up" }), "stand-in-voice-2");
    await runCareerInterviewCall({ engine: second, nodeId: project.id });
    expect(second.asked.map((turn) => turn.question.probe)).not.toContain("ambiguity");

    await new Promise((resolve) => setTimeout(resolve, 5));
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "answer", source: "answer:newer", passage: "Saltmarsh had no team lead.", stance: "unclear" });
    expect(startCareerInterview({ nodeId: project.id }).question).toMatchObject({ probe: "ambiguity" });
  });

  it("does not read the facts an engine extracted as the owner disputing a source", async () => {
    const project = seedCrawledProject();
    const engine = scriptedEngine((_, i) =>
      i === 0 ? { kind: "answer", text: "Yes, that's right.", extracted: { claims: ["About 40 ferries used it"] }, moveOn: true } : { kind: "control", control: "wrap_up" },
    );
    await runCareerInterviewCall({ engine, nodeId: project.id });
    expect(listCareerEvidence({ nodeId: project.id }).some((item) => item.stance === "unclear")).toBe(true);
    expect(startCareerInterview({ nodeId: project.id }).question?.probe).not.toBe("ambiguity");
  });

  it("asks a summary again when a later crawl replaced the one the owner confirmed", async () => {
    const project = upsertCareerNode({ kind: "project", name: "Kelpwatch", summary: "Sensor dashboards for seaweed farms.", confirmationState: "owner_confirmed" });
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "owner", source: "owner:earlier", passage: "Kelpwatch: sensor dashboards for seaweed farms.", ownerConfirmed: true });
    upsertCareerNode({ kind: "project", name: "Kelpwatch", summary: "A water-quality alerting service." });
    const state = startCareerInterview({ nodeId: project.id });
    expect(state.question).toMatchObject({ facet: "summary" });
    expect(state.question!.text).toContain("A water-quality alerting service.");
  });
});

describe("a topic with nothing on file yet, by text", () => {
  it("asks what the answer is about and saves it there", async () => {
    const lines = ["We built a tide-table API for harbour masters.", "project: Harbourline", "/wrap"];
    const engine = createTextConversationEngine({ read: async () => lines.shift() ?? null, write: () => {} });
    const outcome = await runCareerInterviewCall({ engine, topic: "tide tables" });
    expect(outcome.status).toBe("completed");
    const harbourline = findCareerNode("project", "Harbourline")!;
    expect(harbourline.confirmationState).toBe("proposed");
    expect(listCareerEvidence({ nodeId: harbourline.id }).some((item) => item.passage.includes("tide-table API"))).toBe(true);
  });
});
