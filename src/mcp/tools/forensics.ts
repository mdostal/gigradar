import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  LABELED_ENTITY_KINDS,
  LABEL_EVIDENCE_KINDS,
  SCAM_CATEGORIES,
  SCAM_SOURCE_CHANNELS,
  buildForensicsExport,
  getMarketForensicsReport,
  listEntityEvidence,
  listRepostChains,
  listScamIncidents,
  rebuildRepostChains,
  recordEntityEvidence,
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
        "Export the analytics-only Market Forensics report for publication: pulled/reappeared KPIs, the ghosting headline (no response / all applications, with age bands and non-overlapping cohorts), top repeat-reposting entities, platform-harvester funnels, and the scam taxonomy. Anonymized by default (entities become 'Entity #n'; no names, domains, summaries or URLs). Pass named: true for real names, each named row carrying its evidence reference. An entity kind without stored evidence reads 'unverified'. Strictly analytics-only; never blocks applying.",
      inputSchema: {
        format: z
          .enum(["json", "markdown"])
          .optional()
          .describe("Output format: 'json' (default) or 'markdown' (Freefall-ready Markdown)."),
        named: z
          .boolean()
          .optional()
          .describe("Export real entity names with their evidence references. Default false: anonymized."),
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
    ({ format, named, topLimit }) =>
      runTool(() => {
        const report = getMarketForensicsReport({ topLimit });
        if (format === "markdown") {
          return {
            format: "markdown",
            mode: named === true ? "named" : "anonymized",
            generatedAt: report.generatedAt,
            analyticsOnly: report.analyticsOnly,
            kpis: report.kpis,
            markdown: toMarkdownReport(report, { named }),
          };
        }
        return buildForensicsExport(report, { named });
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
        entityName: z
          .string()
          .min(1)
          .max(256)
          .describe(
            "The company, platform, agency or sender domain the incident is about; never a person. An email address is reduced to its domain.",
          ),
        senderEmail: z
          .string()
          .max(256)
          .optional()
          .describe("Used only to derive senderDomain; the address itself is not stored."),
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
        summary: z
          .string()
          .min(1)
          .max(2000)
          .describe("Concise factual summary; name no individual (email addresses are redacted)."),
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

  server.registerTool(
    "record_entity_evidence",
    {
      title: "Record evidence for an entity label",
      description:
        "Store the evidence that an entity is a staffing_agency, aggregator or platform_harvester: a receipt message id, one or more listing URLs, or a repost chain key of the same company. Only a label with stored evidence is exported as that kind; one that only the built-in name list suggests reads 'unverified'. Idempotent per reference. Returns the entity's evidence on file.",
      inputSchema: {
        company: z.string().min(1).max(256).describe("The entity (company, platform, agency) being labeled."),
        entityKind: z.enum(LABELED_ENTITY_KINDS).describe("The label the evidence supports."),
        evidenceKind: z
          .enum(LABEL_EVIDENCE_KINDS)
          .describe("receipt_message (message id), listing_url (http(s) URL) or chain (repost chain key)."),
        evidenceRef: z
          .string()
          .min(1)
          .max(2048)
          .optional()
          .describe("The message id, listing URL or chain key."),
        urls: z
          .array(z.string().min(1).max(2048))
          .max(50)
          .optional()
          .describe("Several listing URLs at once (evidenceKind listing_url)."),
        note: z.string().max(1000).optional().describe("What the evidence shows; name no individual."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) =>
      runTool(() => {
        const recorded = recordEntityEvidence(args);
        return {
          recorded,
          evidence: listEntityEvidence({ company: args.company }),
        };
      }),
  );
}
