import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  SCAM_CATEGORIES,
  SCAM_SOURCE_CHANNELS,
  getMarketForensicsReport,
  listRepostChains,
  listScamIncidents,
  rebuildRepostChains,
  recordScamIncident,
  toMarkdownReport,
} from "../../lib/store/market-forensics.js";
import {
  READ_ONLY,
  WRITE_IDEMPOTENT,
  listCursorSchema,
  listLimitSchema,
  paginateList,
  runTool,
} from "../tool-kit.js";

export function registerForensicsTools(server: McpServer): void {
  server.registerTool(
    "get_market_forensics",
    {
      title: "Get market forensics report",
      description:
        "Read the analytics-only Market Forensics report: pulled/reappeared KPIs, top repeat-reposting companies, ghosting rate cohort comparison, platform-harvester funnels, and verified scam taxonomy. Strictly analytics-only; never blocks applying. Optionally returns a Freefall-ready Markdown snapshot.",
      inputSchema: {
        format: z
          .enum(["json", "markdown"])
          .optional()
          .describe("Output format: 'json' (default) or 'markdown' (includes Freefall export Markdown)."),
        anonymize: z
          .boolean()
          .optional()
          .describe("When format is 'markdown', replace company/entity names with anonymized labels."),
        topLimit: z
          .number()
          .int()
          .positive()
          .max(50)
          .optional()
          .describe("Maximum number of top repeat-reposting companies to include (default 15)."),
      },
      annotations: READ_ONLY,
    },
    ({ format, anonymize, topLimit }) =>
      runTool(() => {
        const report = getMarketForensicsReport({ topLimit });
        if (format === "markdown") {
          return {
            format: "markdown",
            anonymize: anonymize === true,
            generatedAt: report.generatedAt,
            analyticsOnly: report.analyticsOnly,
            kpis: report.kpis,
            markdown: toMarkdownReport(report, { anonymize }),
          };
        }
        return report;
      }),
  );

  server.registerTool(
    "sync_repost_chains",
    {
      title: "Sync analytics-only repost chains",
      description:
        "Idempotently rebuild cross-ID repost chains from tracked gigs and applications into repost_chains and repost_chain_members. Strictly analytics-only (analytics_only = 1); preserves existing notes and manual/email-imported members and never blocks applying.",
      inputSchema: {
        includeTopChains: z
          .boolean()
          .optional()
          .describe("Include up to 10 top repost chains in the response summary."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ includeTopChains }) =>
      runTool(() => {
        const result = rebuildRepostChains();
        if (includeTopChains) {
          return {
            ...result,
            topChains: listRepostChains({ limit: 10 }),
          };
        }
        return result;
      }),
  );

  server.registerTool(
    "list_scam_incidents",
    {
      title: "List scam and market-weirdness incidents",
      description:
        "List logged fraud, platform-harvesting, impersonation, pay-to-play, and ghost-repost incidents from the scam_incidents ledger, newest first, with optional filters and pagination.",
      inputSchema: {
        category: z.enum(SCAM_CATEGORIES).optional().describe("Filter by scam taxonomy category."),
        entityName: z.string().min(1).optional().describe("Case-insensitive substring match on entity name."),
        sourceChannel: z
          .enum(SCAM_SOURCE_CHANNELS)
          .optional()
          .describe("Filter by source channel (email, linkedin, board, manual, scan)."),
        verifiedOnly: z.boolean().optional().describe("When true, return only verified incidents."),
        limit: listLimitSchema,
        cursor: listCursorSchema,
      },
      annotations: READ_ONLY,
    },
    ({ category, entityName, sourceChannel, verifiedOnly, limit, cursor }) =>
      runTool(() => {
        const all = listScamIncidents({
          category,
          entityName,
          sourceChannel,
          verifiedOnly,
          limit: 1000,
        });
        const page = paginateList(all, { limit, cursor });
        return {
          incidents: page.items,
          total: page.total,
          nextCursor: page.nextCursor,
        };
      }),
  );

  server.registerTool(
    "record_scam_incident",
    {
      title: "Record a scam or talent-pool trap incident",
      description:
        "Create or idempotently update an incident in the Market Forensics scam_incidents ledger (e.g. platform_harvest funnel like Crewlia -> micro1, ghost_repost_loop, impersonation, fabricated_company, pay_to_play, confidential_mode_phish).",
      inputSchema: {
        id: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Optional stable incident ID for idempotent upserts; derived automatically if omitted."),
        occurredAt: z
          .string()
          .min(1)
          .optional()
          .describe("ISO date or timestamp when the incident occurred (defaults to now)."),
        category: z.enum(SCAM_CATEGORIES).describe("Scam or market-weirdness taxonomy category."),
        entityName: z.string().min(1).max(256).describe("Primary company, platform, or agency name."),
        senderName: z.string().max(256).optional(),
        senderEmail: z.string().max(256).optional(),
        senderDomain: z.string().max(256).optional(),
        platformFunnelSource: z
          .string()
          .max(256)
          .optional()
          .describe("Upstream bait/outreach brand in a funnel (e.g. Crewlia, Begun)."),
        platformFunnelTarget: z
          .string()
          .max(256)
          .optional()
          .describe("Downstream platform-harvester target (e.g. micro1, Mercor)."),
        gigKey: z.string().max(256).optional(),
        url: z.string().max(2048).optional(),
        summary: z.string().min(1).max(2000).describe("Concise factual summary of the incident."),
        evidenceExcerpt: z.string().max(4000).optional(),
        sourceChannel: z.enum(SCAM_SOURCE_CHANNELS).optional().describe("Default: email."),
        verified: z.boolean().optional().describe("Whether this incident is verified (default: true)."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) =>
      runTool(() => ({
        incident: recordScamIncident(args),
      })),
  );
}
