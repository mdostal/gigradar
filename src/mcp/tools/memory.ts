// Answer-memory tools (answer-memory story): the owner's confirmed answers
// to recurring application-form questions, so an agent filling a form looks
// the answer up here instead of asking again (or, worse, guessing).
//
// Thin clients of src/lib/apply/answer-memory.ts. No config is read here;
// the memory adapter (src/lib/memory/) reads the raw `memory` section
// itself. The answers are the owner's own personal data: they stay in
// their database, and go to a second memory backend only if the owner
// configured one.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { recallAnswersFromMemory, rememberAnswer } from "../../lib/apply/answer-memory.js";
import { READ_ONLY, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

export function registerMemoryTools(server: McpServer): void {
  server.registerTool(
    "list_answers",
    {
      title: "List saved form answers",
      description:
        "Your confirmed answers to the questions application forms keep asking (work authorization, citizenship, address, availability, rates, past-project facts). Pass `query` (the form's question, or a few keywords) to get the matching answers, best first; omit it for all of them. Check this before answering any application question. If nothing matches, the answer is not known: ask the owner, then save it with remember_answer. Never infer one answer from another.",
      inputSchema: {
        query: z.string().optional().describe("A form question or keywords to match. Omit to list every saved answer."),
      },
      annotations: READ_ONLY,
    },
    (args) => runTool(async () => ({ answers: await recallAnswersFromMemory(args.query) })),
  );

  server.registerTool(
    "remember_answer",
    {
      title: "Save a form answer",
      description:
        "Saves one confirmed answer so it is never asked for again. Saving a topic that already exists replaces its answer, which is also how a wrong answer is corrected. Save only what the owner stated or what a cited source shows; say which in `source`.",
      inputSchema: {
        topic: z.string().min(1).describe('Short stable name for the fact, e.g. "work-authorization" or "home-address".'),
        question: z.string().min(1).describe("How forms phrase the question, including common variants, for matching."),
        answer: z.string().min(1).describe("The answer exactly as it should be given."),
        category: z.string().optional().describe('Optional grouping, e.g. "eligibility", "contact", "rates", "experience".'),
        source: z.string().optional().describe('Where the answer came from, e.g. "owner, 2026-12-03".'),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) => runTool(() => rememberAnswer(args)),
  );
}
