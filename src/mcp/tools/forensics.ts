import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readRawConfig } from "../../lib/config/save.js";
import { MarketForensicsConfigSchema } from "../../lib/config/schema.js";
import type { MarketForensicsConfig } from "../../lib/types.js";
import {
  SCAM_CATEGORIES,
  anonymizeReport,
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

/** The owner's harvester / aggregator / staffing-agency lists, from the raw config. Empty when unset or invalid. */
function ownerLists(): MarketForensicsConfig {
  try {
    return MarketForensicsConfigSchema.safeParse(readRawConfig()?.marketForensics).data ?? {};
  } catch {
    return {};
  }
}

export function registerForensicsTools(server: McpServer): void {
  server.registerTool(
    "get_market_forensics",
    {
      title: "Get market forensics report",
      description:
        "Read the analytics-only Market Forensics report: ghosting (no response / all applications, with disjoint cohorts by listing pattern including same-id relists, and age bands), pulled applications (as /metrics counts them), repeat reposters (staffing agencies excluded), the owner's platform-harvester list (config marketForensics) and incident category counts. Every rate carries its numerator and denominator. Strictly analytics-only; never blocks applying. Optionally a Markdown snapshot; anonymize applies to both formats.",
      inputSchema: {
        format: z
          .enum(["json", "markdown"])
          .optional()
          .describe("Output format: 'json' (default) or 'markdown' (includes Freefall export Markdown)."),
        anonymize: z
          .boolean()
          .optional()
          .describe("Replace company, platform and role names with labels and export incidents as category counts only (no summaries, evidence, URLs or domains). Applies to JSON and Markdown."),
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
        const full = getMarketForensicsReport({ topLimit, lists: ownerLists() });
        const report = anonymize === true ? anonymizeReport(full) : full;
        if (format === "markdown") {
          return {
            format: "markdown",
            anonymize: anonymize === true,
            generatedAt: report.generatedAt,
            analyticsOnly: report.analyticsOnly,
            kpis: report.kpis,
            markdown: toMarkdownReport(report),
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
        "Idempotently rebuild repost chains from tracked gigs and applications into repost_chains and repost_chain_members. A chain is one role (the cross-channel dedupe key); it counts extra listing ids on the same board and same-id relists, never copies on two boards or a merged gig's alias URLs. Strictly analytics-only (analytics_only = 1); preserves existing notes and manual/email-imported members and never blocks applying.",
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
        const result = rebuildRepostChains({ lists: ownerLists() });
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
        "Create or update an incident in the Market Forensics scam_incidents ledger (platform_harvest funnel from an outreach brand to a talent platform, ghost_repost_loop, impersonation, fabricated_company, pay_to_play, confidential_mode_phish, ...). Unverified unless verified is true AND an evidenceExcerpt or url is given or already stored. Re-recording an id keeps every stored field that is not given again. No person's name or email address is stored: a sender is recorded by domain only.",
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
        senderDomain: z.string().max(256).optional().describe("The sender's domain (an organisation, not a person)."),
        platformFunnelSource: z
          .string()
          .max(256)
          .optional()
          .describe("Upstream outreach brand in a funnel (the name the message came under)."),
        platformFunnelTarget: z
          .string()
          .max(256)
          .optional()
          .describe("Downstream platform the funnel leads to."),
        gigKey: z.string().max(256).optional(),
        url: z.string().max(2048).optional().describe("Link to the evidence (listing, message, page)."),
        summary: z.string().min(1).max(2000).describe("Concise factual summary of the incident."),
        evidenceExcerpt: z.string().max(4000).optional().describe("Quoted evidence. Do not include a person's name or email address."),
        sourceChannel: z.enum(SCAM_SOURCE_CHANNELS).optional().describe("Default: email."),
        verified: z.boolean().optional().describe("Mark verified (default false). Requires an evidenceExcerpt or url, given now or already stored."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) =>
      runTool(() => ({
        incident: recordScamIncident(args),
      })),
  );
}
