// The agent path for saved answers stays unconfirmed (PANT-3135): an agent
// saves a candidate and asks the owner to confirm it on /answers; no tool
// call marks it owner-confirmed.
import { expect, it } from "vitest";
import { listConfirmedDraftAnswers } from "../../lib/content/answer-sources.js";
import { recallAnswers } from "../../lib/apply/answer-memory.js";
import { callTool, connectedClient, expectToolError, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const ANSWER = { topic: "Notice Period", question: "What is your notice period?", answer: "Two weeks", source: "owner, stated in the thread" };

it("returns the exact saved answer and the dashboard link without confirming it", async () => {
  expect(parseJsonResult(await callTool("remember_answer", ANSWER))).toMatchObject({ savedBy: "agent" });

  const request = parseJsonResult(await callTool("get_answer_confirmation", { topic: "notice-period", baseUrl: "http://gigradar.localhost/" }));

  expect(request).toEqual({
    topic: "notice-period",
    question: "What is your notice period?",
    answer: "Two weeks",
    category: null,
    source: "owner, stated in the thread",
    savedBy: "agent",
    confirmed: false,
    confirmPath: "/answers?topic=notice-period#answer-notice-period",
    confirmUrl: "http://gigradar.localhost/answers?topic=notice-period#answer-notice-period",
  });
  expect(recallAnswers()[0]?.savedBy).toBe("agent");
  expect(listConfirmedDraftAnswers()).toEqual([]);
});

it("offers no tool that can mark an answer owner-confirmed", async () => {
  const { client, close } = await connectedClient();
  try {
    const { tools } = await client.listTools();
    for (const name of ["remember_answer", "get_answer_confirmation"]) {
      const schema = tools.find((t) => t.name === name)?.inputSchema.properties ?? {};
      expect(Object.keys(schema), name).not.toContain("savedBy");
    }
  } finally {
    await close();
  }
  await callTool("remember_answer", ANSWER);
  await callTool("remember_answer", { ...ANSWER, savedBy: "owner" });
  expect(recallAnswers()[0]?.savedBy).toBe("agent");
});

it("says so when the topic is not saved", async () => {
  expect(expectToolError(await callTool("get_answer_confirmation", { topic: "unknown-topic" }))).toMatch(/No saved answer/);
});
