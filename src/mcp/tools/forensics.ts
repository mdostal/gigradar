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
  WRITE_OPEN_WORLD,
  listCursorSchema,
  listLimitSchema,
  paginateList,
  runTool,
} from "../tool-kit.js";
import {
  evaluateScamAlertGate,
  setCounterpartyDisposition,
  verifyCounterparty,
} from "../../lib/forensics/counterparty-vet.js";
import { getGig } from "../../lib/store/gigs.js";
import { getDb } from "../../lib/store/db.js";
import type { Config } from "../../lib/types.js";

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
          .describe("Output format: 'json' (default) or 'markdown' (a Markdown snapshot)."),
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

  server.registerTool(
    "verify_counterparty",
    {
      title: "Verify counterparty domain, gig, or inbox message",
      description:
        "Run (or refresh) deterministic counterparty verification on a domain, URL, gig key, or inbox message ID: checks scam_incidents ledger, cached RDAP domain age & registrant country, link/template mismatches, virtual fintech bank addresses, and outreach heuristics. Advisory by default — never blocks unless the user explicitly opted in.",
      inputSchema: {
        domain: z.string().trim().max(256).optional().describe("Domain to verify (e.g. example.com)."),
        url: z.string().trim().max(2048).optional().describe("URL to verify."),
        entityName: z.string().trim().max(256).optional().describe("Company or recruiting agency name."),
        gigKey: z.string().trim().max(256).optional().describe("Gig key to verify from the store."),
        inboxMessageId: z.string().trim().max(256).optional().describe("Inbox message ID from inbox_followups."),
        sender: z.string().trim().max(256).optional().describe("Optional sender email/header."),
        subject: z.string().trim().max(500).optional().describe("Optional email subject."),
        body: z.string().max(20_000).optional().describe("Optional email or page body text."),
        forceRefresh: z.boolean().optional().describe("Bypass 7-day RDAP cache and re-check live."),
      },
      annotations: WRITE_OPEN_WORLD,
    },
    (args) =>
      runTool(async () => {
        const raw = readRawConfig() as { scamAlerts?: Config["scamAlerts"] } | undefined;
        let domain = args.domain;
        let url = args.url;
        let entityName = args.entityName;
        let sender = args.sender;
        let subject = args.subject;
        let body = args.body;

        if (args.gigKey) {
          const gig = getGig(args.gigKey);
          if (!gig) throw new Error(`verify_counterparty: no gig found with key "${args.gigKey}"`);
          url = url ?? gig.applyUrl ?? gig.url;
          entityName = entityName ?? gig.company ?? undefined;
          body = body ?? gig.description ?? undefined;
        }
        if (args.inboxMessageId) {
          const row = getDb()
            .prepare(`SELECT sender, sender_domain, subject FROM inbox_followups WHERE message_id = ? LIMIT 1`)
            .get(args.inboxMessageId) as { sender: string | null; sender_domain: string | null; subject: string | null } | undefined;
          if (!row) throw new Error(`verify_counterparty: no inbox message found with id "${args.inboxMessageId}"`);
          sender = sender ?? row.sender ?? undefined;
          domain = domain ?? row.sender_domain ?? undefined;
          subject = subject ?? row.subject ?? undefined;
        }
        if (!domain && !url && !entityName && !sender) {
          throw new Error("verify_counterparty: provide at least one of domain, url, entityName, gigKey, inboxMessageId, or sender");
        }

        const verification = await verifyCounterparty(
          { domain, url, entityName, sender, subject, body, forceRefresh: args.forceRefresh },
          { config: { scamAlerts: raw?.scamAlerts } },
        );
        const gate = evaluateScamAlertGate(verification, { scamAlerts: raw?.scamAlerts });
        return {
          verification,
          gate,
        };
      }),
  );

  server.registerTool(
    "set_scam_alert_disposition",
    {
      title: "Set user disposition on a counterparty scam alert",
      description:
        "Set the owner's disposition on a counterparty verification: 'dismissed' (Proceed Anyway — suppresses the warning badge), 'blocked' (Opt-in Block — gates submissions for this domain/entity), 'clear' (reset disposition), or 'record_scam' (also records a verified scam_incidents ledger entry by domain/entity without storing personal names or emails).",
      inputSchema: {
        keyOrDomain: z.string().trim().min(1).max(256).describe("Counterparty entity_key, domain, or entity name."),
        action: z.enum(["dismissed", "blocked", "clear", "record_scam"]).describe("Disposition action to apply."),
        note: z.string().trim().max(1000).optional().describe("Optional note explaining the decision."),
        entityName: z.string().trim().max(256).optional(),
        domain: z.string().trim().max(256).optional(),
        category: z.enum(SCAM_CATEGORIES).optional().describe("Used when action is 'record_scam' (default: impersonation)."),
        summary: z.string().trim().max(2000).optional().describe("Used when action is 'record_scam'."),
        evidenceExcerpt: z.string().trim().max(4000).optional().describe("Used when action is 'record_scam'."),
        url: z.string().trim().max(2048).optional(),
        sourceChannel: z.enum(SCAM_SOURCE_CHANNELS).optional(),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ keyOrDomain, action, ...rest }) =>
      runTool(() => setCounterpartyDisposition(keyOrDomain, action, rest)),
  );
}
