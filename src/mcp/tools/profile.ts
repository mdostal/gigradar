import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readProfile, searchProfile } from "../../lib/profile-ingestion/profile-store.js";
import { READ_ONLY, runTool } from "../tool-kit.js";

export function registerProfileTools(server: McpServer) {
  server.registerTool(
    "get_profile_tree",
    {
      title: "Get career profile tree",
      description: "Read the locally imported career profile tree with supporting passages and date variants.",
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
}
