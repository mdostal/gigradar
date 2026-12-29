// Outreach an agent drafted: the owner approves the exact text with a passkey
// in Votum, and it is released once (PANT-3743, docs/outreach-approval.md).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadConfig } from "../../lib/config/load.js";
import { fileDraft, OUTREACH_CHANNELS, readDraft, recordDraftResult, releaseDraft } from "../../lib/outreach/drafts.js";
import { CONTACT_TYPES } from "../../lib/votum/client.js";
import { WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";

const id = z.number().int().positive();
const conversation = z.object({
  id: z.string().trim().min(1).max(500).describe("The thread's id: Gmail's hex thread id, or the id in LinkedIn's conversation address."),
  messages: z.array(z.object({
    from: z.string().min(1), at: z.string().min(1), text: z.string(), mine: z.boolean().describe("The owner wrote it."),
  })).min(1).max(1_000).describe("Every message you can read, oldest first, word for word."),
}).nullable().describe("The conversation as it is right now. null only when you looked and there is none yet.");

export function registerOutreachTools(server: McpServer): void {
  server.registerTool("file_outreach", {
    title: "Ask the owner to approve a message",
    description: "File one Gmail or LinkedIn message for the owner's passkey approval, as a reply or a new conversation. Sends nothing. The same draft gives the same request; changed text gives a new one that replaces it. A refused draft comes back with the owner's reason: change the text, don't ask again. again=true asks once more only after a request ended without an answer.",
    inputSchema: {
      channel: z.enum(OUTREACH_CHANNELS),
      account: z.string().trim().min(1).max(200).describe("The owner's address or profile it goes out from."),
      to: z.array(z.string().trim().min(1).max(320)).min(1).max(50).describe("Email addresses, or LinkedIn profile URLs. A name alone is refused."),
      cc: z.array(z.string().trim().min(1).max(320)).max(50).optional(),
      subject: z.string().trim().max(500).optional(),
      body: z.string().min(1).max(20_000),
      why: z.string().trim().min(15).max(1_000).describe("Why this message, in plain words. The owner reads it."),
      contactType: z.enum(CONTACT_TYPES),
      company: z.string().trim().min(1).max(200).nullable().describe("The company the contact writes for, for the scam check. null only when there is none. The owner sees which."),
      gigKey: z.string().min(1).optional().describe("The gig this is about, if there is one."),
      conversation,
      again: z.boolean().optional(),
    },
    annotations: WRITE_OPEN_WORLD,
  }, (input) => runTool(() => fileDraft(loadConfig(), input)));

  server.registerTool("check_outreach", {
    title: "Check a filed message",
    description: "The state of a message filed with file_outreach: waiting, approved, refused (with the owner's reason), ended, released, sent, failed or unknown. Approved is not a permission to send: call release_outreach.",
    inputSchema: { id, waitSeconds: z.number().int().min(0).max(50).optional() },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, waitSeconds = 0 }) => runTool(() => readDraft(loadConfig(), id, { waitMs: waitSeconds * 1_000 })));

  server.registerTool("release_outreach", {
    title: "Take the permission to send, once",
    description: "Release an approved message, once and for good. Read the conversation again first and pass it: if it changed since the owner saw it, the approval ends. Only released=true allows sending, and only the returned message. For Gmail, fill the compose box before this call and pass the tab's tabId.",
    inputSchema: { id, conversation, tabId: z.string().min(1).max(200).optional() },
    annotations: WRITE_OPEN_WORLD,
  }, ({ id, ...input }) => runTool(() => releaseDraft(loadConfig, id, input)));

  server.registerTool("record_outreach_result", {
    title: "Record what came of a released message",
    description: "Record sent, failed or unknown for a released message. Use unknown when you can't tell. No result gives a second release.",
    inputSchema: {
      id, outcome: z.enum(["sent", "failed", "unknown"]),
      reference: z.string().trim().min(1).max(500).optional(), note: z.string().trim().min(1).max(1_000).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, outcome, ...detail }) => runTool(() => recordDraftResult(loadConfig(), id, outcome, detail)));
}
