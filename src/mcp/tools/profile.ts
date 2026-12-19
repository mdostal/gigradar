import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { rememberAnswer } from "../../lib/apply/answer-memory.js";
import { PROFILE_RULE_CATEGORY, profileRuleSchema } from "../../lib/profile-ingestion/overrides.js";
import { readProfile, searchProfile } from "../../lib/profile-ingestion/profile-store.js";
import { READ_ONLY, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

export function registerProfileTools(server: McpServer) {
  server.registerTool(
    "get_profile_tree",
    {
      title: "Get career profile tree",
      description:
        "Read the locally imported career profile tree with supporting passages and date variants, after the owner's rules are applied. `rules` lists every saved rule and how many nodes it changed; a rule with `matched: 0` or a `problem` did nothing.",
      annotations: READ_ONLY,
    },
    () => runTool(readProfile),
  );
  server.registerTool(
    "search_profile",
    {
      title: "Search career profile",
      description: "Search the imported career profile for matching career evidence.",
      inputSchema: { query: z.string().trim().min(1), limit: z.number().int().min(1).max(50).optional() },
      annotations: READ_ONLY,
    },
    ({ query, limit }) => runTool(async () => searchProfile(await readProfile(), query, limit)),
  );
  server.registerTool(
    "save_profile_rule",
    {
      title: "Save a career profile rule",
      description:
        "Saves one correction the owner stated about their career tree. A rule always wins over what the imported documents say, and applies on the next read without a re-import. It is kept in answer memory under category `profile-rule` (see it with list_answers; saving the same topic again replaces it). Rule shapes: " +
        '{"op":"same-employer","names":["Old Name"],"as":"Current Name"} merges spellings or a renamed company into one employer; ' +
        '{"op":"not-employer","name":"X","kind":"client","under":"Real Employer"} turns a wrongly listed employer into a client or project of the real one and moves its roles there; ' +
        '{"op":"set-dates","kind":"role","name":"Title","employer":"Employer","start":"2019-03","end":null} fixes dates (the documents\' dates stay visible as superseded); ' +
        '{"op":"rename","kind":"role","from":"Old","to":"New","employer":"Employer"}; ' +
        '{"op":"remove","kind":"skill","name":"X"} drops a wrong claim. Save only what the owner stated.',
      inputSchema: {
        topic: z.string().min(1).describe('Short stable name for the rule, e.g. "northwind-is-one-employer".'),
        statement: z.string().trim().min(1).describe("The owner's correction in their own plain words. Shown beside every node the rule changes."),
        rule: profileRuleSchema,
        source: z.string().optional().describe('Where the rule came from, e.g. "owner, 2026-12-05".'),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ topic, statement, rule, source }) =>
      runTool(async () => {
        const saved = rememberAnswer({ topic, question: statement, answer: JSON.stringify(rule), category: PROFILE_RULE_CATEGORY, source });
        const result = (await readProfile())?.rules.find((item) => item.topic === saved.topic);
        return { topic: saved.topic, statement, rule, matched: result?.matched ?? 0 };
      }),
  );
}
