import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { InterviewScorecard } from "../../app/profile/interview-scorecard.js";
import { saveConfig } from "../../lib/config/save.js";
import { learningPreview } from "../../lib/episodes/learning-signals.js";
import { recordApplication, recordScan } from "../../lib/store/index.js";
import { getEvaluation, queueLearning, type Evaluation } from "../../lib/store/interview-evaluations.js";
import { callTool, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

const model = vi.hoisted(() => vi.fn());
vi.mock("ai", async original => ({ ...await original<typeof import("ai")>(), generateText: model }));
vi.mock("../../lib/config/env-store.js", async original => ({
  ...await original<typeof import("../../lib/config/env-store.js")>(),
  resolveLlmCredential: () => ({ kind: "api-key", provider: "anthropic", value: "test-only" }),
}));
useIsolatedGigradarHome();

const invoke = async <T,>(name: string, args: Record<string, unknown>) => parseJsonResult(await callTool(name, args)) as T;
type Page = { items: ReturnType<typeof learningPreview>; next: string };
const pull = (cursor?: string, limit = 50) => invoke<Page>("list_learning_signals", { cursor, limit });
const miss = { category: "factual_miss", severity: "high", suggestedFix: "Ask Lin at RedCo", correction: "NDA zephyr", nodeId: null };
const turn = { index: 0, topic: "Caching", accuracy: 2, delivery: 7, framing: 6, depth: 5, terminology: 5,
  critique: "Contact lin@redco.test", improvements: [miss] };

async function fixture() {
  saveConfig(validConfigDoc());
  const gigKey = "exampleboard:lead";
  recordScan([{ sourceId: "exampleboard", gigs: [makeGig({ sourceId: "exampleboard", externalId: "lead", title: "Lead" })] }]);
  recordApplication({ gigKey, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-11-20T10:00:00Z" });
  // The round carries private context that must never reach the feed.
  const add = async () => (await invoke<{ round: { id: number } }>("save_interview_round", { gigKey, type: "technical",
    link: "https://meet.redco.test/zephyr", notes: "RedCo NDA zephyr, pay 250k", people: [{ name: "Lin", email: "lin@redco.test" }] })).round.id;
  const roundId = await add();
  const next = await add();
  const judge = async (externalId: string) => {
    const transcript = [{ speaker: "Lin", text: "I forgot third party secret" },
      { speaker: "Ada", text: "I think RedCo NDA zephyr lin@redco.test" },
      { speaker: "Ada", text: "RedCo confidential" }];
    const { episode } = await invoke<{ episode: { id: number } }>("ingest_episode",
      { externalId, title: "RedCo", occurredAt: "2026-11-21", body: "Private notes", transcript });
    model.mockResolvedValueOnce({ output: { turns: [turn, { ...turn, index: 1, topic: "Lin at RedCo lin@redco.test NDA zephyr" }] } });
    return invoke<Evaluation>("judge_interview", { episodeId: episode.id, roundId });
  };
  return { next, judge, gigKey };
}

it("previews the stripped batch and pages by queue order across recordings, edits and retries", async () => {
  const { judge } = await fixture();
  const first = await judge("first");
  const second = await judge("second");
  const evaluation = getEvaluation(first.episodeId)!;
  const html = renderToStaticMarkup(<InterviewScorecard evaluation={evaluation} episodeId={first.episodeId} />);
  expect(html).toContain("Offload all 2 gaps to Suada");
  expect(html).toContain("Offload to Suada");
  expect(html).toContain("third_party_stripped");
  expect(html).toMatch(/roundType&quot;: &quot;technical&quot;[\s\S]*interviewedAt&quot;: &quot;2026-11-21&quot;[\s\S]*queuedAt&quot;: &quot;set when you offload/);
  const ids = evaluation.improvements.map(i => i.id);
  expect(() => queueLearning(ids, {}, "stale")).toThrow(/Refresh/);
  expect(() => queueLearning([...ids, second.improvements[0]!.id])).toThrow();
  expect((await pull()).items).toEqual([]);
  const groups = evaluation.improvements.map(i => learningPreview(i, evaluation.turns[i.turnIndex]!));
  const before = new Date().toISOString();
  queueLearning(ids, {}, JSON.stringify(groups));
  queueLearning(ids);
  const a = await pull(undefined, 1);
  const b = await pull(a.next);
  const all = [...a.items, ...b.items];
  const queuedAt = (all[0]?.detail as { queuedAt?: string }).queuedAt!;
  expect(queuedAt >= before && queuedAt <= new Date().toISOString()).toBe(true);
  expect(all).toEqual(groups.flat().map(item => item.kind === "gap" ? { ...item, detail: { ...item.detail, queuedAt } } : item));
  for (const item of all.filter(item => item.kind === "gap")) {
    expect(Object.keys(item.detail).sort()).toEqual(["category", "interviewedAt", "queuedAt", "roundType", "severity"]);
    expect(item.detail).toMatchObject({ roundType: "technical", interviewedAt: "2026-11-21", queuedAt });
  }
  expect(all.map(item => item.kind)).toEqual(["gap", "external_result", "demand_signal", "gap", "external_result"]);
  expect(all[0]).toMatchObject({ subject: "Caching", evidence: [{ passage: "I think" }], detail: { severity: "high" } });
  expect(all[1]?.detail).toMatchObject({ score: 2, outOf: 10 });
  expect(all[2]?.detail).toEqual({ interviews: 2 });
  expect(JSON.stringify(all)).not.toMatch(/Ada|Lin\b|RedCo|NDA|zephyr|@|third party|forgot|confidential|Private|meet|250k|lead|exampleboard/i);
  for (const item of all) {
    expect(item.sensitivity).toBe("third_party_stripped");
    expect(item.evidence[0]?.ref).toBeTruthy();
    expect(new Date(item.observedAt).toISOString()).toBeTruthy();
  }
  expect(await pull(b.next)).toEqual({ items: [], next: b.next });
  queueLearning([second.improvements[0]!.id]);
  expect((await pull(b.next)).items).toHaveLength(3);
  await invoke("ingest_episode", { externalId: "second", title: "Edited", occurredAt: "2026-11-21", body: "Edited" });
  expect((await pull(b.next)).items).toEqual([]);
  expectToolError(await callTool("list_learning_signals", { cursor: "bad" }));
});

it("closes only the approved gap and refreshes generated prep, saved prep and cheatsheets", async () => {
  const { judge, next, gigKey } = await fixture();
  const evaluation = await judge("one");
  const id = evaluation.improvements[0]!.id;
  await invoke("update_interview_improvement", { id, handoffStatus: "sent_to_suada" });
  const gap = (await pull()).items[0]!;
  const marked = { type: "learning.marked", concept: gap.subject, attempts: 2, at: new Date().toISOString() };
  const approval = { sourceRef: gap.sourceRef, approved: true, event: marked };
  const tool = "accept_learning_event";
  for (const invalid of [{ approved: false }, { sourceRef: gap.sourceRef + "-result" },
    { event: { ...marked, attempts: 0 } }, { event: { ...marked, concept: "SQL" } },
    { event: { ...marked, at: "2020-01-01T00:00:00Z" } }]) {
    expectToolError(await callTool(tool, { ...approval, ...invalid }));
  }
  const prep = () => {
    model.mockResolvedValueOnce({ output: { focus: "Design", likelyQuestions: [], talkingPoints: [], followUps: [], questionsToAsk: [] } });
    return invoke("generate_round_prep", { roundId: next });
  };
  expect(JSON.stringify(await prep())).toContain("Caching");
  for (let i = 0; i < 2; i++) expect(await invoke(tool, approval)).toMatchObject({ handoffStatus: "closed" });
  expect(getEvaluation(evaluation.episodeId)?.improvements[0]?.handoffStatus).toBe("closed");
  expect((await pull()).items).toEqual([]);
  const verifiedGaps = ["Gap Closed (Verified in Suada) · Caching"];
  expect(await invoke("list_interview_rounds", { gigKey })).toMatchObject({
    rounds: expect.arrayContaining([expect.objectContaining({ id: next, prep: expect.objectContaining({ verifiedGaps }) })]),
  });
  expect(await prep()).toMatchObject({ prep: { verifiedGaps } });
  expect(await invoke("get_call_cheatsheet", { roundId: next })).toMatchObject({ notes: { verifiedGaps } });
  await invoke("update_interview_improvement", { id, handoffStatus: "new" });
  await invoke("update_interview_improvement", { id, handoffStatus: "closed" });
  expect(JSON.stringify(await invoke("get_call_cheatsheet", { roundId: next }))).not.toContain("Verified in Suada");
  expectToolError(await callTool(tool, approval));
  queueLearning([evaluation.improvements[1]!.id]);
  const other = (await pull()).items[0]!;
  const event = { type: "learning.mastery.changed", concept: other.subject, from: 0.4, to: 0.8, at: new Date().toISOString() };
  const mastery = { approved: true, sourceRef: other.sourceRef, event };
  expectToolError(await callTool(tool, mastery));
  expectToolError(await callTool(tool, { ...mastery, verifiedAttempts: 1, event: { ...event, to: 0.3 } }));
  expect(await invoke(tool, { ...mastery, verifiedAttempts: 1 })).toMatchObject({ handoffStatus: "closed" });
});
