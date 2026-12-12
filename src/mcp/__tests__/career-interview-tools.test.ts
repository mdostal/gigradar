// The live career interview over MCP (PANT-2019): suggest a topic, start an
// interview, answer and correct turns, switch and resume, list and complete.
// Every name here is invented.
import { expect, it } from "vitest";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

type Question = { nodeId: number | null; facet: string | null; probe: string; text: string } | null;
type State = { session: { id: number; status: string }; brief?: { text: string }; question: Question };
type Turn = { savedToGraph: string[]; retracted?: string[]; question: Question; note?: string };

it("runs a multi-turn interview through the tools, with live graph writes, correction, switching and completion", async () => {
  const project = parseJsonResult(
    await callTool("upsert_career_node", { kind: "project", name: "Tessellate", summary: "A POS terminal app for corner shops.", statement: "Tessellate is a POS app" }),
  ) as { node: { id: number } };
  const employer = parseJsonResult(await callTool("upsert_career_node", { kind: "employer", name: "Corvid Labs", statement: "I worked at Corvid Labs" })) as {
    node: { id: number };
  };

  const topics = parseJsonResult(await callTool("suggest_interview_topics", { limit: 5 })) as Array<{ key: string; kind: string; focusNodeIds: number[] }>;
  const topic = topics.find((item) => item.focusNodeIds.includes(project.node.id))!;
  expect(topic.kind).toBe("gap");

  const started = parseJsonResult(await callTool("start_career_interview", { suggestionKey: topic.key, origin: "agent", confirmation: "immediate" })) as State;
  expect(started.session.status).toBe("active");
  expect(started.brief!.text).toContain("Tessellate (project)");
  expect(started.question).toMatchObject({ nodeId: project.node.id });
  const sessionId = started.session.id;

  const first = parseJsonResult(
    await callTool("continue_career_interview", {
      sessionId,
      answer: "Yes. Built in Go with Echo.",
      extracted: { skills: [{ name: "Go", version: "1.22" }, { name: "Echo" }] },
    }),
  ) as Turn;
  expect(first.savedToGraph).toEqual(expect.arrayContaining(["Saved to graph: new skill Echo", "Saved to graph: linked Tessellate uses_skill Echo"]));

  // The owner reads the diff: it was Gin, not Echo.
  const fixed = parseJsonResult(
    await callTool("continue_career_interview", { sessionId, retractLast: true, answer: "Yes. Built in Go with Gin.", extracted: { skills: [{ name: "Go" }, { name: "Gin" }] } }),
  ) as Turn;
  expect(fixed.retracted).toEqual(expect.arrayContaining(["removed skill Echo"]));
  const detail = parseJsonResult(await callTool("get_career_graph", { nodeId: project.node.id })) as { edges: Array<{ relation: string; other: { name: string } }> };
  expect(detail.edges.map((edge) => edge.other.name).sort()).toEqual(["Gin", "Go"]);

  expectToolError(await callTool("continue_career_interview", { sessionId }));
  expectToolError(
    await callTool("continue_career_interview", { sessionId, answer: "It moved shops into payments", extracted: { domains: [{ name: "Payments", transferable: true }] } }),
  );

  const switched = parseJsonResult(await callTool("switch_career_interview_topic", { nodeId: employer.node.id, confirmation: "immediate" })) as State & { paused: { id: number } };
  expect(switched.paused.id).toBe(sessionId);
  expect(switched.question).toMatchObject({ nodeId: employer.node.id });

  const listed = parseJsonResult(await callTool("list_career_interviews", { status: "paused" })) as Array<{ session: { id: number }; pendingQuestion: string }>;
  expect(listed.map((item) => item.session.id)).toEqual([sessionId]);
  expect(listed[0]!.pendingQuestion).toBe(fixed.question!.text);

  const resumed = parseJsonResult(await callTool("switch_career_interview_topic", { resumeSessionId: sessionId })) as State;
  expect(resumed.question!.text).toBe(fixed.question!.text);

  const conversation = parseJsonResult(await callTool("list_career_interviews", { sessionId })) as { conversation: Array<{ role: string; retractedAt: string | null }> };
  expect(conversation.conversation.filter((turn) => turn.role === "owner" && !turn.retractedAt)).toHaveLength(1);

  const done = parseJsonResult(await callTool("complete_career_interview", { sessionId, note: "Outcomes next" })) as { session: { status: string }; savedToGraph: string[] };
  expect(done.session.status).toBe("completed");
  expect(done.savedToGraph.some((line) => line.includes("uses_skill Gin"))).toBe(true);
  expectToolError(await callTool("continue_career_interview", { sessionId, answer: "more" }));
});
