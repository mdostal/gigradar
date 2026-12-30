import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { InterviewScorecard } from "../../app/profile/interview-scorecard.js";
import { saveConfig } from "../../lib/config/save.js";
import { ownerTurns, parseJudgment } from "../../lib/episodes/interview-judge.js";
import { getDb, recordApplication, recordScan } from "../../lib/store/index.js";
import { upsertEpisode } from "../../lib/store/episodes.js";
import { upsertCareerNode } from "../../lib/store/career-graph.js";
import { getEvaluation, type Evaluation } from "../../lib/store/interview-evaluations.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

const model = vi.hoisted(() => vi.fn());
vi.mock("ai", async original => ({ ...await original<typeof import("ai")>(), generateText: model }));
vi.mock("../../lib/config/env-store.js", async original => ({
  ...await original<typeof import("../../lib/config/env-store.js")>(),
  resolveLlmCredential: () => ({ kind: "api-key", provider: "anthropic", value: "test-only" }),
}));

useIsolatedGigradarHome();
const evidence = { speaker: "Ada", text: "Our Atlas cache uses FIFO, so it evicts the least recently used entry.", startSec: 6, endSec: 11 };
const miss = { category: "factual_miss", severity: "high", suggestedFix: "Contrast eviction rules.", correction: "FIFO removes the oldest insertion.", nodeId: null };
const turn = { index: 0, topic: "Caching", accuracy: 2, delivery: 7, framing: 6, depth: 5, terminology: 5,
  critique: "Distinguish FIFO from LRU.", improvements: [miss] };

describe("interview judge", () => {
  it("rejects partial, fabricated, duplicate, invalid or unsupported results", () => {
    for (const bad of [{ accuracy: 11 }, { index: 1 }, { quote: "fake" }, { improvements: [{ ...miss, correction: null }] },
      { improvements: [{ ...miss, nodeId: 3 }] }, { improvements: [{ ...miss, correction: null, category: "jargon_gap" }] }]) {
      expect(() => parseJudgment({ turns: [{ ...turn, ...bad }] }, [evidence], [])).toThrow();
    }
    expect(() => parseJudgment({ turns: [turn, turn] }, [evidence, evidence], [])).toThrow(/duplicate/);
    expect(() => parseJudgment({ turns: [turn] }, [evidence, evidence], [])).toThrow(/incomplete/);
  });

  it("accepts owner aliases but excludes duplicate and conflicting speaker identities", () => {
    const owner = { names: ["Ada"], emails: ["owner@example.test"] };
    const { episode } = upsertEpisode({ source: "loom", externalId: "call", occurredAt: "2026-12-01",
      title: "Panel", body: "Private", metadata: { transcript: [evidence] },
      participants: [{ name: "Ada", email: "guest@example.test" }] });
    expect(ownerTurns(episode, owner)).toEqual([]);
    const self = { name: "Ada", owner: true };
    expect(ownerTurns({ ...episode, participants: [self, ...episode.participants] }, owner)).toEqual([]);
    expect(ownerTurns({ ...episode, participants: [self] }, { names: [], emails: [] })).toEqual([evidence]);
  });

  it("migrates existing episodes, grounds MCP results, persists decisions and refreshes prep", async () => {
    saveConfig(validConfigDoc());
    const gigKey = "exampleboard:lead";
    recordScan([{ sourceId: "exampleboard", gigs: [makeGig({ sourceId: "exampleboard", externalId: "lead", title: "Lead" })] }]);
    recordApplication({ gigKey, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-11-20T10:00:00Z" });
    const invoke = async (name: string, args: Record<string, unknown>) => parseJsonResult(await callTool(name, args));
    const add = async () => (await invoke("save_interview_round", { gigKey, type: "technical" }) as { round: { id: number } }).round.id;
    const roundId = await add();
    const next = await add();
    const other = { speaker: "Interviewer", text: "Confidential question" };
    const input = { externalId: "one", title: "Panel", occurredAt: "2026-11-21", body: "Private notes", transcript: [other, evidence] };
    const episodeId = (await invoke("ingest_episode", input) as {episode: {id: number}}).episode.id;
    const db = getDb();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='interview_evaluations'").get()).toBeUndefined();
    const node = upsertCareerNode({ kind: "skill", name: "Atlas", confirmationState: "owner_confirmed" });
    upsertCareerNode({ kind: "skill", name: "FIFO", summary: "Unverified claim", confirmationState: "proposed" });
    const local = { ...miss, severity: "low", category: "delivery", correction: null, suggestedFix: "Pause first." };
    model.mockResolvedValueOnce({ output: { turns: [{ ...turn, improvements: [local, miss,
      { ...local, category: "jargon_gap", nodeId: node.id, suggestedFix: "Explain Atlas as a cache." },
      { ...local, category: "depth", suggestedFix: "Compare costs." }] }] } });
    const result = await invoke("judge_interview", { episodeId, roundId }) as Evaluation;
    expect(model.mock.calls[0]![0].prompt).not.toMatch(/Confidential question|Private notes|Unverified claim/);
    expect(result).toMatchObject({ overallScore: 5, roundId, turns: [{ quote: evidence }] });
    expect(Object.getPrototypeOf(getEvaluation(episodeId)!.improvements[0]!)).toBe(Object.prototype);
    expect(result.improvements[0]).toMatchObject({ ...miss, destination: "suada", handoffStatus: "new" });
    expect(expectToolError(await callTool("update_interview_improvement", {
      id: result.improvements[1]!.id, handoffStatus: "sent_to_suada",
    }))).toContain("local coaching");
    expect(result.improvements[2]?.nodeName).toBe("Atlas");
    expect(await invoke("get_interview_evaluation", { episodeId })).toEqual(result);
    expect(await invoke("list_interview_improvements", { roundId })).toMatchObject({ total: 4 });
    expect(renderToStaticMarkup(<InterviewScorecard evaluation={result} episodeId={episodeId} />)).toContain(miss.correction);
    model.mockResolvedValueOnce({ output: { focus: "Design", likelyQuestions: [], talkingPoints: [], followUps: [], questionsToAsk: [] } });
    const packet = await invoke("generate_round_prep", { roundId: next }) as { prep: { topFixes: string[]; practiceTopics: string[] } };
    expect(packet.prep.topFixes).toHaveLength(3);
    // PANT-4336: open gap topics, deduplicated, for "Practise this"; topics only.
    expect(packet.prep.practiceTopics).toEqual([...new Set(result.improvements.map(i => i.conceptTopic))].slice(0, 3));
    expect(packet.prep.topFixes[0]).toContain(miss.correction);
    expect(await invoke("get_call_cheatsheet", { roundId: next })).toMatchObject({ notes: { topFixes: packet.prep.topFixes } });
    expect(JSON.stringify(await invoke("get_call_cheatsheet", { roundId }))).not.toContain(miss.correction);
    await invoke("update_interview_improvement", { id: result.improvements[0]!.id, handoffStatus: "closed" });
    expect(JSON.stringify(await invoke("get_call_cheatsheet", { roundId: next }))).not.toContain(miss.correction);
    expect((await invoke("judge_interview", { episodeId, roundId }) as Evaluation).improvements[0]?.handoffStatus).toBe("closed");
    await invoke("ingest_episode", { ...input, transcript: [other] });
    expect(expectToolError(await callTool("judge_interview", { episodeId, roundId }))).toMatch(/No owner speech/);
    expect(await invoke("list_interview_improvements", { episodeId })).toMatchObject({ total: 0 });
    expect(model).toHaveBeenCalledTimes(2);
  });
});
