import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findCareerNode, getCareerNodeDetail, upsertCareerNode } from "../../store/career-graph.js";
import { getContent } from "../../store/content.js";
import { openIsolatedDb } from "../../store/db.js";
import { listConsolidationProposals, listEpisodes, upsertEpisode } from "../../store/episodes.js";
import { listInteractions, listPeople } from "../../store/people.js";
import { syncCircleback, type CirclebackMeeting } from "../circleback.js";
import { decideConsolidationProposals, runConsolidation, stageAgentProposals } from "../consolidate.js";
import { syncGitEpisodes } from "../git.js";

// Every name below is invented.
const owner = { names: ["Avery Owner"], emails: ["avery@example.test"] };
const NOW = "2026-12-10T00:00:00Z";

function meeting(id: string, updatedAt: string): CirclebackMeeting {
  return {
    id,
    name: `Intro call ${id}`,
    createdAt: updatedAt,
    updatedAt,
    duration: 1200,
    status: "READY",
    notes: "We discussed the data platform migration.",
    attendees: [
      { name: "Avery Owner", email: "avery@example.test" },
      { name: "Robin Vale", email: "robin@acme.test", title: "VP Engineering", companyName: "Acme Robotics" },
    ],
    actionItems: [],
  };
}

function fakeApi(meetings: CirclebackMeeting[]) {
  return (async (input: string | URL) => {
    const url = new URL(String(input));
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.pathname === "/api/meetings") return json({ meetings });
    if (url.pathname.endsWith("/transcript")) {
      return json([
        { speaker: "Robin Vale", text: "Tell me about the migration.", timestamp: 3 },
        { speaker: "Avery Owner", text: "We cut costs by 30% moving to Kafka.", timestamp: 9 },
        { speaker: "Robin Vale", text: "We grew revenue 50% last year.", timestamp: 20 },
      ]);
    }
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    return json(meetings.find((m) => m.id === id));
  }) as typeof fetch;
}

let db: DatabaseSync;
beforeEach(() => {
  db = openIsolatedDb();
});
afterEach(() => db.close());

describe("runConsolidation", () => {
  it("stages people, interactions, owner stories and practised skills, with provenance, and writes nothing else", async () => {
    upsertCareerNode({ kind: "skill", name: "Kafka", lastPracticedAt: "2025-01-01" }, { db });
    await syncCircleback({ apiKey: "k", db, fetchFn: fakeApi([meeting("m1", "2026-12-01T10:00:00Z")]), sleep: async () => {} });

    const run = runConsolidation({ owner, db, now: NOW });
    expect(run).toMatchObject({ episodes: 1, byKind: { person: 1, interaction: 1, story: 1, practice: 1 } });
    const proposals = listConsolidationProposals({}, { db });
    expect(proposals.map((p) => p.kind).sort()).toEqual(["interaction", "person", "practice", "story"]);
    // The owner is never proposed as a contact, and another speaker's numbers are not the owner's story.
    expect(proposals.some((p) => p.label.includes("Avery"))).toBe(false);
    const story = proposals.find((p) => p.kind === "story")!;
    expect(story.payload).toMatchObject({ text: "We cut costs by 30% moving to Kafka." });
    expect(story.provenance).toMatchObject({ source: "circleback", externalId: "m1", passage: "We cut costs by 30% moving to Kafka.", extractor: "rules" });
    expect(proposals.every((p) => p.status === "proposed")).toBe(true);

    // Nothing is promoted without review.
    expect(listPeople({}, { db })).toHaveLength(0);
    expect(findCareerNode("skill", "Kafka", { db })!.lastPracticedAt?.slice(0, 10)).toBe("2025-01-01");
    expect(listEpisodes({ pending: true }, { db })).toHaveLength(0);
  });

  it("is idempotent end to end: sync, consolidate, approve, re-sync and re-consolidate add no duplicate people, notes or proposals", async () => {
    upsertCareerNode({ kind: "skill", name: "Kafka", lastPracticedAt: "2025-01-01" }, { db });
    const api = fakeApi([meeting("m1", "2026-12-01T10:00:00Z")]);
    await syncCircleback({ apiKey: "k", db, fetchFn: api, sleep: async () => {} });
    runConsolidation({ owner, db, now: NOW });

    const decided = decideConsolidationProposals({ approve: "all" }, { db, now: NOW });
    expect(decided.errors).toEqual([]);
    expect(decided.approved).toHaveLength(4);
    const [person] = listPeople({}, { db });
    expect(person).toMatchObject({ name: "Robin Vale", role: "VP Engineering", company: { name: "Acme Robotics" } });
    const interactions = listInteractions({ personIds: [person!.id] }, { db });
    expect(interactions).toHaveLength(1);
    expect(interactions[0]).toMatchObject({ kind: "call-note", source: "episode:circleback:m1" });
    const story = decided.approved.find((a) => "contentId" in a.result)!;
    expect(getContent(story.result.contentId as string, { db })).toMatchObject({ text: "We cut costs by 30% moving to Kafka.", useFor: "evidence" });
    const kafka = getCareerNodeDetail(findCareerNode("skill", "Kafka", { db })!.id, { db, now: NOW })!;
    expect(kafka.node.lastPracticedAt?.slice(0, 10)).toBe("2026-12-01");
    expect(kafka.evidence.map((e) => e.source)).toContain("episode:circleback:m1");

    // Re-sync (nothing new), touch the episode so it is re-read, consolidate again: nothing new anywhere.
    await syncCircleback({ apiKey: "k", db, fetchFn: api, sleep: async () => {} });
    await syncCircleback({ apiKey: "k", db, fetchFn: api, sleep: async () => {}, full: true });
    db.prepare("UPDATE episodes SET consolidated_at = NULL").run();
    expect(runConsolidation({ owner, db, now: NOW })).toMatchObject({ episodes: 1, staged: 0 });
    expect(listConsolidationProposals({}, { db })).toHaveLength(4);
    expect(listPeople({}, { db })).toHaveLength(1);
    expect(listInteractions({ personIds: [person!.id] }, { db })).toHaveLength(1);
    // Deciding again is reported, never re-applied.
    expect(decideConsolidationProposals({ approve: [decided.approved[0]!.id] }, { db }).errors[0]!.error).toMatch(/already approved/);
  });

  it("keeps a dismissed candidate dismissed and does not propose a person already in memory", async () => {
    await syncCircleback({ apiKey: "k", db, fetchFn: fakeApi([meeting("m1", "2026-12-01T10:00:00Z")]), sleep: async () => {} });
    runConsolidation({ owner, db, now: NOW });
    const person = listConsolidationProposals({ kind: "person" }, { db })[0]!;
    expect(decideConsolidationProposals({ dismiss: [person.id] }, { db })).toMatchObject({ dismissed: [person.id], errors: [] });
    db.prepare("UPDATE episodes SET consolidated_at = NULL").run();
    runConsolidation({ owner, db, now: NOW });
    expect(listConsolidationProposals({ kind: "person" }, { db }).map((p) => p.status)).toEqual(["dismissed"]);
    expect(listPeople({}, { db })).toHaveLength(0);
  });

  it("applies an owner's edit before approving", async () => {
    await syncCircleback({ apiKey: "k", db, fetchFn: fakeApi([meeting("m1", "2026-12-01T10:00:00Z")]), sleep: async () => {} });
    runConsolidation({ owner, db, now: NOW });
    const person = listConsolidationProposals({ kind: "person" }, { db })[0]!;
    const result = decideConsolidationProposals(
      { approve: [person.id], edits: [{ id: person.id, payload: { kind: "person", name: "Robin Vale", email: "robin@acme.test", role: "CTO", company: "Acme Robotics" } }] },
      { db },
    );
    expect(result.errors).toEqual([]);
    expect(listPeople({}, { db })[0]).toMatchObject({ role: "CTO" });
  });

  it("proposes languages from commits: practice for a known skill, a new node otherwise", async () => {
    upsertCareerNode({ kind: "skill", name: "TypeScript", lastPracticedAt: "2026-01-01" }, { db });
    const log = "\x1eaaaaaaaa1\x1f2026-12-01T10:00:00+00:00\x1fAdd consumer\nsrc/a.ts\ndb/b.sql\n";
    await syncGitEpisodes({ db, repos: [{ path: "/work/robot-arm" }], authors: ["a"], gitLog: async () => log, now: NOW });
    runConsolidation({ owner, db, now: NOW });
    const proposals = listConsolidationProposals({}, { db });
    expect(proposals.map((p) => [p.kind, p.label])).toEqual([
      ["practice", "Practised TypeScript on 2026-12-01"],
      ["graph_node", "New skill: SQL"],
    ]);
    decideConsolidationProposals({ approve: "all" }, { db, now: NOW });
    expect(findCareerNode("skill", "SQL", { db })).toMatchObject({ confirmationState: "owner_confirmed" });
  });
});

describe("stageAgentProposals", () => {
  it("stages a candidate only when it quotes the episode", () => {
    const { episode } = upsertEpisode(
      { source: "manual", externalId: "n1", occurredAt: "2026-12-01", title: "Panel notes", body: "Robin Vale leads the platform team and is hiring in Q1." },
      { db },
    );
    const fact = { kind: "person_fact" as const, personName: "Robin Vale", fact: "Hiring for the platform team in Q1", occurredAt: "2026-12-01" };
    expect(() => stageAgentProposals(episode.id, [{ payload: fact, passage: "Robin is my best friend" }], { db })).toThrow(/not in episode/);
    const [staged] = stageAgentProposals(episode.id, [{ payload: fact, passage: "leads the platform team and is   hiring in Q1" }], { db });
    expect(staged).toMatchObject({ created: true, proposal: { kind: "person_fact", provenance: { extractor: "agent" } } });
    expect(stageAgentProposals(episode.id, [{ payload: fact, passage: "hiring in Q1" }], { db })[0]!.created).toBe(false);
    decideConsolidationProposals({ approve: "all" }, { db });
    const [person] = listPeople({}, { db });
    expect(listInteractions({ personIds: [person!.id] }, { db })).toMatchObject([{ kind: "fact", summary: "Hiring for the platform team in Q1" }]);
  });

  it("rejects an unknown edge relation", () => {
    const { episode } = upsertEpisode({ source: "manual", externalId: "n2", occurredAt: "2026-12-01", title: "x", body: "Kafka helped with Flink." }, { db });
    const edge = { kind: "graph_edge" as const, from: { kind: "skill", name: "Kafka" }, to: { kind: "skill", name: "Flink" }, relation: "loves" };
    expect(() => stageAgentProposals(episode.id, [{ payload: edge, passage: "Kafka helped" }], { db })).toThrow(/relation must be/);
  });
});
