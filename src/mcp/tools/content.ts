import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { searchContent } from "../../lib/content/retrieval.js";
import { ContentInputSchema } from "../../lib/content/schema.js";
import { addContent, listContent } from "../../lib/store/content.js";
import { READ_ONLY, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

export function registerContentTools(server: McpServer): void {
  server.registerTool("list_content", {
    title: "List content",
    description: "List metadata for the applicant's local content library, including item IDs and drafting controls.",
    annotations: READ_ONLY,
  }, () => runTool(() => listContent().map(({ text: _text, ...item }) => item)));

  server.registerTool("add_content", {
    title: "Add content",
    description: "Save applicant-provided material locally. Repeating the same source and text returns the existing item.",
    inputSchema: ContentInputSchema,
    annotations: WRITE_IDEMPOTENT,
  }, (input) => runTool(() => {
    const { text: _text, ...item } = addContent(input);
    return item;
  }));

  server.registerTool("search_content", {
    title: "Search content",
    description: "Return ranked excerpts and item IDs from enabled library material, for voice or evidence.",
    inputSchema: z.object({
      query: z.string().trim().min(1).max(2000),
      purpose: z.enum(["voice", "evidence"]).default("evidence"),
      limit: z.number().int().min(1).max(20).default(6),
    }),
    annotations: READ_ONLY,
  }, ({ query, purpose, limit }) => runTool(() => searchContent(listContent(), query, purpose, limit)));
}
