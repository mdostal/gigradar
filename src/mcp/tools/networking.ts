import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  listNetworkingOpportunities, NETWORKING_KINDS, NETWORKING_OUTCOMES, NETWORKING_STATUSES,
  recordNetworkingOpportunity, updateNetworkingOpportunity, weeklyNetworkingSuggestions,
} from "../../lib/store/networking.js";
import { DEFAULT_LIST_LIMIT, gigKeySchema, listCursorSchema, listLimitSchema, paginateList, READ_ONLY, runTool, WRITE_IDEMPOTENT } from "../tool-kit.js";

const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const text = z.string().trim().min(1);

export function registerNetworkingTools(server: McpServer): void {
  server.registerTool("list_networking_opportunities", {
    title: "List networking opportunities",
    description: `List local networking opportunities, linked people, follow-up dates and recorded outcomes. Intro reconciliation includes the platform label, timestamped evidence, remaining action and manual correction guidance. Returns { opportunities, total, nextCursor } (up to ${DEFAULT_LIST_LIMIT} per page by default; pass cursor from nextCursor to page).`,
    inputSchema: {
      limit: listLimitSchema,
      cursor: listCursorSchema,
    },
    annotations: READ_ONLY,
  }, ({ limit, cursor }) =>
    runTool(() => {
      const page = paginateList(listNetworkingOpportunities(), { limit, cursor });
      return { opportunities: page.items, total: page.total, nextCursor: page.nextCursor };
    }));

  server.registerTool("record_networking_opportunity", {
    title: "Record a networking opportunity",
    description: "Record a cited intro, event, community post, panel or podcast call locally. Use the same source_ref when retrying the same opportunity. Intros are due on their date by default, and events with named people are due the day after. Use follow_up_at to override or disable that reminder. This tool only records information.",
    inputSchema: {
      source_ref: text.describe("Stable source identifier, such as the original platform post URL."),
      kind: z.enum(NETWORKING_KINDS),
      platform: text.describe("Platform id from list_accounts, or email for a direct introduction."),
      title: text,
      platform_label: text.optional().describe("Observed intro status on the community. Supply one counterpart with their email handle for local reconciliation."),
      date,
      url: z.url().optional(),
      follow_up_at: date.nullable().optional(),
      people: z.array(z.object({
        id: z.number().int().positive().optional(),
        name: text.optional(),
        handles: z.array(z.object({ channel: text, handle: text })).optional(),
      })).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ source_ref, platform_label, follow_up_at, ...input }) => runTool(() =>
    recordNetworkingOpportunity({ ...input, sourceRef: source_ref, platformLabel: platform_label, followUpAt: follow_up_at })));

  server.registerTool("update_networking_opportunity", {
    title: "Update a networking opportunity",
    description: "Set local status, outcome, or the next follow-up date. Link an existing application by gig_key when the opportunity led to it. Recording an outcome closes the follow-up unless status is explicitly set to open.",
    inputSchema: {
      id: z.number().int().positive(),
      status: z.enum(NETWORKING_STATUSES).optional(),
      outcome: z.enum(NETWORKING_OUTCOMES).optional(),
      gig_key: gigKeySchema.nullable().optional(),
      follow_up_at: date.nullable().optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, gig_key, follow_up_at, ...input }) => runTool(() =>
    updateNetworkingOpportunity(id, { ...input, gigKey: gig_key, followUpAt: follow_up_at })));

  server.registerTool("reserve_networking_suggestions", {
    title: "Reserve weekly networking suggestions",
    description: "Reserve and return up to three concrete actions with source links per UTC calendar week. Dismissed and completed items are excluded and still count toward that week's cap. Follow links yourself to take action.",
    inputSchema: {},
    annotations: WRITE_IDEMPOTENT,
  }, () => runTool(() => weeklyNetworkingSuggestions()));
}
