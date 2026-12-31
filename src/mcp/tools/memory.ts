// Answer-memory tools (answer-memory story): the owner's confirmed answers
// to recurring application-form questions, so an agent filling a form looks
// the answer up here instead of asking again (or, worse, guessing).
// An agent's save is always unconfirmed; get_answer_confirmation hands
// the owner the exact answer and the dashboard link (/answers) where only
// the owner confirms it. No tool here can mark an answer owner-confirmed.
//
// Thin clients of src/lib/apply/answer-memory.ts. No config is read here;
// the memory adapter (src/lib/memory/) reads the raw `memory` section
// itself. The answers are the owner's own personal data: they stay in
// their database, and go to a second memory backend only if the owner
// configured one.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { listAnswersForReview, normalizeTopic, recallAnswersFromMemory, rememberAnswer } from "../../lib/apply/answer-memory.js";
import { dashboardBaseUrl } from "../../lib/local-address.js";
import { MEMORY_SYNC_SOURCES, syncMemory } from "../../lib/memory/backfill.js";
import { memoryStatus } from "../../lib/memory/index.js";
import { DEFAULT_LIST_LIMIT, READ_ONLY, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, listCursorSchema, listLimitSchema, paginateList, runTool } from "../tool-kit.js";

export function registerMemoryTools(server: McpServer): void {
  server.registerTool(
    "list_answers",
    {
      title: "List saved form answers",
      description:
        `Saved candidates for the questions application forms keep asking (work authorization, citizenship, address, availability, rates, past-project facts). Pass \`query\` (the form's question, or a few keywords) to get the matching answers, best first; omit it for all of them. Returns { answers, total, nextCursor } (up to ${DEFAULT_LIST_LIMIT} per page by default; pass cursor from nextCursor to page). Only answers with savedBy=owner are confirmed. If no confirmed answer matches, ask the owner. Never infer one answer from another.`,
      inputSchema: {
        query: z.string().optional().describe("A form question or keywords to match. Omit to list every saved answer."),
        limit: listLimitSchema,
        cursor: listCursorSchema,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      runTool(async () => {
        const page = paginateList(await recallAnswersFromMemory(args.query), { limit: args.limit, cursor: args.cursor });
        return { answers: page.items, total: page.total, nextCursor: page.nextCursor };
      }),
  );

  server.registerTool(
    "remember_answer",
    {
      title: "Save a form answer",
      description:
        "Saves an unconfirmed agent answer. Saving an existing topic replaces it. Record the basis in `source`; this text does not establish owner confirmation, even when the owner stated the answer in the thread. To get it confirmed, call get_answer_confirmation and show the owner its answer and link.",
      inputSchema: {
        topic: z.string().min(1).describe('Short stable name for the fact, e.g. "work-authorization" or "home-address".'),
        question: z.string().min(1).describe("How forms phrase the question, including common variants, for matching."),
        answer: z.string().min(1).describe("The answer exactly as it should be given."),
        category: z.string().optional().describe('Optional grouping, e.g. "eligibility", "contact", "rates", "experience".'),
        source: z.string().optional().describe('Where the answer came from, e.g. "owner, 2026-12-03".'),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) => runTool(() => rememberAnswer({ ...args, savedBy: "agent" })),
  );

  server.registerTool(
    "get_answer_confirmation",
    {
      title: "Ask the owner to confirm a saved answer",
      description:
        "Returns one saved answer exactly as stored, whether the owner has confirmed it, and the dashboard link (`confirmUrl`, or only `confirmPath` when no dashboard is running) where the owner confirms it with one click or edits it. Show the owner `answer` verbatim and the link. Read-only: no MCP tool marks an answer owner-confirmed; only the owner does, on the dashboard's /answers page. Until then the answer stays unconfirmed and drafts and form fills do not reuse it.",
      inputSchema: {
        topic: z.string().min(1).describe("The saved answer's topic, as remember_answer or list_answers returned it."),
        baseUrl: z.string().trim().url().optional().describe("GigRadar's address for the link. Defaults to the running dashboard."),
      },
      annotations: READ_ONLY,
    },
    ({ topic, baseUrl }) =>
      runTool(() => {
        const key = normalizeTopic(topic);
        const saved = listAnswersForReview().find((a) => a.topic === key);
        if (!saved) throw new Error(`No saved answer for "${key}". Save it with remember_answer first.`);
        const base = dashboardBaseUrl(baseUrl);
        const confirmPath = `/answers?topic=${encodeURIComponent(key)}#answer-${encodeURIComponent(key)}`;
        return {
          topic: saved.topic,
          question: saved.question,
          answer: saved.answer,
          category: saved.category,
          source: saved.source,
          savedBy: saved.savedBy,
          confirmed: saved.savedBy === "owner",
          confirmPath,
          ...(base ? { confirmUrl: base + confirmPath } : {}),
        };
      }),
  );

  server.registerTool(
    "get_memory_status",
    {
      title: "Get memory backend status",
      description:
        "Where gigradar's memory is written and recalled from: the configured memory service (or none), whether it answers right now, its endpoint (host and port, never a credential), its home, collection prefix and vector mode, and how many records have been copied to it, by kind. `active: \"local\"` means recall is using the local store, either because no service is configured or because it is down.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () => runTool(() => memoryStatus()),
  );

  server.registerTool(
    "sync_memory",
    {
      title: "Copy local memory to the memory service",
      description:
        "Copies what gigradar already holds to its configured memory service, once: people, companies and interactions (contact details removed), enabled content items not marked never-quote, and owner-confirmed career graph nodes. Records the service already has unchanged are skipped, so running it again sends only what is new or changed. Writes only to the service in gigradar's own config; with none configured it sends nothing. Stops at the first failure (an issue is raised) and resumes from there on the next run. `dry_run` counts without sending.",
      inputSchema: {
        sources: z.array(z.enum(MEMORY_SYNC_SOURCES)).min(1).max(MEMORY_SYNC_SOURCES.length).optional().describe("Which local stores to copy (default all)."),
        dry_run: z.boolean().optional().describe("Count what would be sent; send nothing."),
        force: z.boolean().optional().describe("Send records again even when the service already has them (adds duplicates on a note-style service)."),
      },
      annotations: { ...WRITE_OPEN_WORLD, idempotentHint: true },
    },
    ({ sources, dry_run, force }) => runTool(() => syncMemory({ sources, dryRun: dry_run, force })),
  );
}
