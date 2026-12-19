import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadConfig } from "../../lib/config/load.js";
import { saveConfig } from "../../lib/config/save.js";
import { SchedulingPolicySchema } from "../../lib/config/schema.js";
import { recordConfirmedBooking } from "../../lib/scheduling/booking.js";
import { listSchedulingRequests, listSchedulingSendLog, markSchedulingAnswered } from "../../lib/scheduling/requests.js";
import { runSchedulingReview, sendSchedulingReply } from "../../lib/scheduling/send.js";
import { READ_ONLY, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";

const id = z.number().int().positive();

export function registerSchedulingTools(server: McpServer): void {
  server.registerTool("list_scheduling_requests", {
    title: "List scheduling requests",
    description: "List requests and their scheduling drafts. Include closed requests to find IDs for booking confirmations.",
    inputSchema: { includeClosed: z.boolean().optional() },
    annotations: READ_ONLY,
  }, ({ includeClosed }) => runTool(() => listSchedulingRequests({}, includeClosed)));

  server.registerTool("list_scheduling_send_log", {
    title: "List scheduling send attempts",
    description: "Read the delivery-attempt log for a scheduling request.",
    inputSchema: { id },
    annotations: READ_ONLY,
  }, ({ id }) => runTool(() => listSchedulingSendLog(id)));

  server.registerTool("review_scheduling_requests", {
    title: "Review scheduling requests",
    description: "Check reply evidence and prepare scheduling drafts. Explicit auto-send rules can deliver matching drafts.",
    inputSchema: {},
    annotations: WRITE_OPEN_WORLD,
  }, () => runTool(async () => {
    await runSchedulingReview(loadConfig());
    return listSchedulingRequests();
  }));

  server.registerTool("approve_scheduling_reply", {
    title: "Approve and send a scheduling reply",
    description: "Approve the exact displayed draft and send it using the mailbox's separate send grant, subject to the policy and kill switch.",
    inputSchema: { id, draft: z.string().min(1).max(8192) },
    annotations: WRITE_OPEN_WORLD,
  }, ({ id, draft }) => runTool(() => sendSchedulingReply(id, { mode: "on-approval", approvedDraft: draft })));

  server.registerTool("mark_scheduling_answered", {
    title: "Mark a scheduling request answered",
    description: "Mark a scheduling request answered after replying yourself.",
    inputSchema: { id },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id }) => runTool(() => {
    markSchedulingAnswered(id);
    return { id };
  }));

  server.registerTool("set_scheduling_policy", {
    title: "Set the scheduling policy",
    description: "Replace the scheduling send policy. Manual means the applicant sends directly. On approval is the default. Auto only sends for named senders or stages. All connected sending requires separate Gmail send consent and honors the global kill switch.",
    inputSchema: { policy: SchedulingPolicySchema },
    annotations: WRITE_IDEMPOTENT,
  }, ({ policy }) => runTool(() => {
    const result = saveConfig({ schedulingPolicy: policy });
    if (!result.ok) throw new Error(result.error);
    return result.data.schedulingPolicy;
  }));

  server.registerTool("confirm_scheduling_booking", {
    title: "Record a confirmed booking",
    description: "Record a confirmed booking against the request's application. Repeating the confirmation updates the same interview round.",
    inputSchema: { id, startsAt: z.iso.datetime({ offset: true }), link: z.url({ protocol: /^https?$/ }) },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, startsAt, link }) => runTool(() => recordConfirmedBooking({ requestId: id, startsAt, link })));
}
