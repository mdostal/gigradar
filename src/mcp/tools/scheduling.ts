import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadConfig } from "../../lib/config/load.js";
import { saveConfig } from "../../lib/config/save.js";
import { SchedulingPolicySchema } from "../../lib/config/schema.js";
import { recordConfirmedBooking } from "../../lib/scheduling/booking.js";
import { approvalNote } from "../../lib/outreach/approval.js";
import { listSchedulingRequests, listSchedulingSendLog, markSchedulingAnswered } from "../../lib/scheduling/requests.js";
import { runSchedulingReview, sendSchedulingReply } from "../../lib/scheduling/send.js";
import { DEFAULT_STALE_AFTER_DAYS, triageSchedulingRequests } from "../../lib/scheduling/triage.js";
import { READ_ONLY, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";

const id = z.number().int().positive();

/** With the state of the owner's passkey approval, where one was asked for. */
const listed = (includeClosed = false) => listSchedulingRequests({}, includeClosed).map((request) => {
  const approval = approvalNote("scheduling", String(request.id));
  return approval ? { ...request, approval } : request;
});

export function registerSchedulingTools(server: McpServer): void {
  server.registerTool("list_scheduling_requests", {
    title: "List scheduling requests",
    description: "List requests and their scheduling drafts. Include closed requests to find IDs for booking confirmations.",
    inputSchema: { includeClosed: z.boolean().optional() },
    annotations: READ_ONLY,
  }, ({ includeClosed }) => runTool(() => listed(includeClosed)));

  server.registerTool("list_scheduling_send_log", {
    title: "List scheduling send attempts",
    description: "Read the delivery-attempt log for a scheduling request.",
    inputSchema: { id },
    annotations: READ_ONLY,
  }, ({ id }) => runTool(() => listSchedulingSendLog(id)));

  server.registerTool("review_scheduling_requests", {
    title: "Review scheduling requests",
    description: "Check reply evidence and prepare scheduling drafts. Explicit auto-send rules can deliver matching drafts. A request put up for passkey approval has `approval`; tell the owner about every `approval.needsAttention`.",
    inputSchema: {},
    annotations: WRITE_OPEN_WORLD,
  }, () => runTool(async () => {
    await runSchedulingReview(loadConfig());
    return listed();
  }));

  server.registerTool("triage_scheduling_requests", {
    title: "Triage open scheduling requests",
    description: "Label every open scheduling request answered (a reply, booked round or later stage shows it), stale (application closed, listing gone, or older than staleAfterDays) or owes-reply, with the reason, and a suggested reply for owes-reply. Sends nothing: the suggested reply is stored apart from the send path and only goes out if the owner sends it. Show the dry-run counts to the owner before passing dryRun=false, which stores the labels and marks answered requests answered.",
    inputSchema: {
      dryRun: z.boolean().default(true),
      staleAfterDays: z.number().int().min(1).max(365).optional().describe("Default ${DEFAULT_STALE_AFTER_DAYS}."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ dryRun, staleAfterDays }) => runTool(() => triageSchedulingRequests(loadConfig(), { dryRun, staleAfterDays })));

  server.registerTool("approve_scheduling_reply", {
    title: "Approve and send a scheduling reply",
    description: "Approve the exact displayed draft and send it using the mailbox's separate send grant, subject to the policy and kill switch. While outreach approval is on, this only asks the owner for a passkey approval in Votum; the scheduler sends the reply once it is approved, and the answer has the request's state and reason. 'held' means it was put up for approval before that was switched off: only the owner releases it, with `npm run outreach:approval`.",
    inputSchema: { id, draft: z.string().min(1).max(8192) },
    annotations: WRITE_OPEN_WORLD,
  }, ({ id, draft }) => runTool(async () => {
    const result = await sendSchedulingReply(id, { mode: "on-approval", approvedDraft: draft });
    const approval = approvalNote("scheduling", String(id));
    return approval ? { result, approval } : result;
  }));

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
