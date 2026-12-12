// Episodes, the consolidation queue and the Skill-Bridge over MCP
// (PANT-2180): add an episode, stage from it (rules and an agent's quoted
// extraction), review the queue and read the Skill-Bridge against an
// archetype from config. All names are invented.
import { expect, it } from "vitest";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

type Proposal = { id: number; kind: string; label: string; status: string; provenance: { passage: string; extractor: string; externalId: string } };

it("takes an episode through the review queue and only promotes what is approved", async () => {
  writeHandEditedConfig(validConfigDoc({ episodes: { owner: { names: ["Avery Owner"] } } }));
  const added = parseJsonResult(
    await callTool("ingest_episode", {
      externalId: "panel-1",
      title: "Panel with Acme Robotics",
      body: "Robin Vale ran the panel. Robin is hiring two platform engineers in Q1.",
      occurredAt: "2026-12-01",
      participants: [{ name: "Robin Vale", email: "robin@acme.test", company: "Acme Robotics" }, { name: "Avery Owner", owner: true }],
    }),
  ) as { status: string; episode: { id: number } };
  expect(added.status).toBe("inserted");

  expect(parseJsonResult(await callTool("run_consolidation"))).toMatchObject({ episodes: 1, byKind: { person: 1, interaction: 1 } });
  const fact = { kind: "person_fact", personName: "Robin Vale", personEmail: "robin@acme.test", fact: "Hiring two platform engineers in Q1", occurredAt: "2026-12-01" };
  expect(expectToolError(await callTool("stage_episode_extraction", { episodeId: added.episode.id, candidates: [{ payload: fact, passage: "Robin wants to hire me" }] }))).toMatch(/not in episode/);
  expect(parseJsonResult(await callTool("stage_episode_extraction", { episodeId: added.episode.id, candidates: [{ payload: fact, passage: "hiring two platform engineers in Q1" }] }))).toMatchObject([{ created: true }]);

  const queue = parseJsonResult(await callTool("list_consolidation_proposals")) as { counts: Record<string, number>; proposals: Proposal[] };
  expect(queue.counts).toEqual({ proposed: 3, approved: 0, dismissed: 0 });
  expect(queue.proposals.every((p) => p.provenance.externalId === "panel-1")).toBe(true);
  expect(queue.proposals.find((p) => p.kind === "person_fact")!.provenance).toMatchObject({ extractor: "agent", passage: "hiring two platform engineers in Q1" });
  expect(parseJsonResult(await callTool("search_people", { query: "Robin" }))).toMatchObject({ people: [] });

  const interaction = queue.proposals.find((p) => p.kind === "interaction")!;
  const decided = parseJsonResult(await callTool("decide_consolidation_proposals", { approve: "all", dismiss: [interaction.id] })) as { approved: unknown[]; dismissed: number[]; errors: unknown[] };
  expect(decided).toMatchObject({ dismissed: [], errors: [] });
  expect(decided.approved).toHaveLength(3);
  expect((parseJsonResult(await callTool("list_consolidation_proposals", { status: "approved" })) as { proposals: unknown[] }).proposals).toHaveLength(3);
  expect(JSON.stringify(parseJsonResult(await callTool("search_people", { query: "Robin" })))).toContain("Robin Vale");

  const listed = parseJsonResult(await callTool("list_episodes")) as { stats: { total: number; pending: number }; episodes: Array<Record<string, unknown>> };
  expect(listed.stats).toMatchObject({ total: 1, pending: 0 });
  expect(listed.episodes[0]).not.toHaveProperty("body");
  expect((parseJsonResult(await callTool("get_episode", { id: added.episode.id })) as { proposals: unknown[] }).proposals).toHaveLength(3);
});

it("reads the Skill-Bridge for a configured archetype or a job description", async () => {
  writeHandEditedConfig(validConfigDoc({ careerGrowth: { archetypes: [{ name: "Streaming Architect", requirements: [{ name: "Kafka", weight: 3 }, { name: "Flink" }] }] } }));
  await callTool("upsert_career_node", { kind: "skill", name: "Kafka", fluencyTier: "proficient", lastPracticedAt: new Date().toISOString().slice(0, 10), statement: "Ran Kafka at work." });
  const report = parseJsonResult(await callTool("get_skill_bridge", { archetype: "streaming architect" })) as { target: unknown; summary: Record<string, number>; plan: Array<{ requirement: string; action: string }> };
  expect(report.target).toEqual({ title: "Streaming Architect", requirements: 2 });
  expect(report.summary).toMatchObject({ verified: 1, delta: 1 });
  expect(report.plan).toMatchObject([{ requirement: "Flink", action: "learn" }]);
  expect(expectToolError(await callTool("get_skill_bridge", { archetype: "nope" }))).toMatch(/Streaming Architect/);
  expect(expectToolError(await callTool("get_skill_bridge", {}))).toMatch(/archetype/);
});

it("sync_episodes skips what config does not enable", async () => {
  writeHandEditedConfig(validConfigDoc());
  expect(parseJsonResult(await callTool("sync_episodes", { skipConsolidation: true }))).toEqual({ circleback: { skipped: expect.any(String) }, git: { skipped: expect.any(String) } });
});
