import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { recordApplication } from "../../lib/store/applications.js";
import { listConsentLog } from "../../lib/store/consent-log.js";
import { READ_ONLY, runTool, WRITE_IDEMPOTENT } from "../tool-kit.js";

export function registerApplicationTools(server: McpServer): void {
  server.registerTool("list_consent_log", {
    title: "List application consent decisions",
    description: "Read the recorded consent text, decision, source, gig, channel and time, newest first.",
    inputSchema: {
      beforeId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional().describe("Only return entries older than this entry ID."),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: READ_ONLY,
  }, (filter) => runTool(() => listConsentLog(filter)));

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
