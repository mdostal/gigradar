import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { recordApplication } from "../../lib/store/applications.js";
import { runTool, WRITE_IDEMPOTENT } from "../tool-kit.js";

export function registerApplicationTools(server: McpServer): void {
  server.registerTool("record_application", {
    title: "Record a sent application",
    description: "Record an application after it has been sent. Stores the actual channel, resume, answers and observed confirmation. This local write never submits an application.",
    inputSchema: {
      gigKey: z.string().trim().min(1),
      channel: z.string().trim().min(1).max(100),
      resumeUsed: z.string().trim().min(1).nullable().describe("Resume ID or filename actually used, or null if unknown or none."),
      answersUsed: z.record(z.string(), z.string()).nullable().describe("Questions mapped to answers actually sent. Use an empty object for no answers or null if unknown."),
      confirmation: z.string().trim().min(1).nullable().describe("Observed confirmation text, URL or receipt reference, if available."),
      submittedAt: z.iso.datetime({ offset: true }).optional().describe("Submission time with timezone. Defaults to now."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (details) => runTool(() => recordApplication(details)));
}
