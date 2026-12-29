// MCP tools for active engagements, contracts, e-sign, retainer burn, and
// invoice sync (PANT-2595).
//
// Secret boundary: DocuSeal and Stripe credentials are read from environment
// variables only at call time (never logged, returned, or echoed in errors).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  compileContractMarkdownOrThrow,
  defaultContractsArchiveDir,
  detectEngagementDrift,
  DocuSealESignProvider,
  ManualBillingProvider,
  ManualESignProvider,
  renderContractPdf,
  sendContractForSignature,
  StripeBillingProvider,
  syncEngagementInvoices,
} from "../../lib/contracts/index.js";
import {
  BILLABLE_MODES,
  CONTRACT_KINDS,
  ENGAGEMENT_STATUSES,
  INVOICE_PROVIDERS,
  INVOICE_STATUSES,
  TIME_ENTRY_CATEGORIES,
  createContract,
  getContract,
  getEngagement,
  getRetainerBurn,
  listContractObligations,
  listContracts,
  listEngagements,
  listInvoices,
  listTimeEntries,
  logTimeEntry,
  updateContract,
} from "../../lib/store/engagements.js";
import { READ_ONLY, WRITE, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "contract"
  );
}

export function registerEngagementTools(server: McpServer) {
  server.registerTool(
    "list_engagements",
    {
      title: "List active and past engagements",
      description:
        "Returns client engagements stored in GigRadar, optionally filtered by status (prospect, active, month_to_month, paused, ended) or gigKey.",
      inputSchema: {
        status: z.enum(ENGAGEMENT_STATUSES).optional().describe("Filter by engagement status."),
        gigKey: z.string().trim().min(1).optional().describe("Filter by linked gig key."),
      },
      annotations: READ_ONLY,
    },
    ({ status, gigKey }) =>
      runTool(() => {
        const engagements = listEngagements({ status, gigKey });
        return { count: engagements.length, engagements };
      }),
  );

  server.registerTool(
    "get_engagement",
    {
      title: "Get engagement details",
      description:
        "Returns a single engagement along with its contracts, obligations, recent invoices, current retainer burn, and drift findings.",
      inputSchema: {
        engagementId: z.string().trim().min(1).describe("Engagement ID."),
        periodYm: z
          .string()
          .regex(/^\d{4}-\d{2}$/, "Expected YYYY-MM")
          .optional()
          .describe("Optional YYYY-MM period for retainer burn and drift checks."),
      },
      annotations: READ_ONLY,
    },
    ({ engagementId, periodYm }) =>
      runTool(() => {
        const engagement = getEngagement(engagementId);
        if (!engagement) {
          throw new Error(`Engagement not found: ${engagementId}`);
        }
        const contracts = listContracts({ engagementId });
        const obligations = contracts.flatMap((c) => listContractObligations({ contractId: c.id }));
        const invoices = listInvoices({ engagementId });
        const resolvedPeriod = periodYm ?? new Date().toISOString().slice(0, 7);
        const retainerBurn = getRetainerBurn(engagementId, resolvedPeriod);
        const drift = detectEngagementDrift(engagementId, { periodYm: resolvedPeriod });
        return {
          engagement,
          contracts,
          obligations,
          invoices,
          retainerBurn,
          drift,
        };
      }),
  );

  server.registerTool(
    "draft_contract",
    {
      title: "Draft a contract for an engagement",
      description:
        "Creates a new versioned contract draft (msa, sow, retainer_continuation, or change_order) with optional Markdown source and typed bracket values.",
      inputSchema: {
        engagementId: z.string().trim().min(1),
        kind: z.enum(CONTRACT_KINDS),
        title: z.string().trim().min(1).max(300),
        parentContractId: z.string().trim().min(1).optional(),
        templateId: z.string().trim().min(1).optional(),
        sourceMd: z.string().optional().describe("Markdown template or body containing {{bracket}} placeholders."),
        brackets: z.record(z.string(), z.unknown()).optional().describe("Bracket key/value map."),
        monthlyFeeCents: z.number().int().nonnegative().optional(),
        monthlyHoursCap: z.number().nonnegative().optional(),
        effectiveDate: z.string().trim().optional(),
        expiresAt: z.string().trim().optional(),
      },
      annotations: WRITE,
    },
    (args) =>
      runTool(() => {
        const engagement = getEngagement(args.engagementId);
        if (!engagement) {
          throw new Error(`Engagement not found: ${args.engagementId}`);
        }
        const contract = createContract({
          engagementId: args.engagementId,
          parentContractId: args.parentContractId ?? null,
          kind: args.kind,
          status: "draft",
          title: args.title,
          templateId: args.templateId ?? null,
          brackets: args.brackets ?? {},
          sourceMd: args.sourceMd ?? null,
          monthlyFeeCents: args.monthlyFeeCents ?? null,
          monthlyHoursCap: args.monthlyHoursCap ?? null,
          effectiveDate: args.effectiveDate ?? null,
          expiresAt: args.expiresAt ?? null,
        });
        return { contract };
      }),
  );

  server.registerTool(
    "render_contract_pdf",
    {
      title: "Compile brackets and render a contract PDF",
      description:
        "Compiles a contract's Markdown template with its bracket values (refusing unresolved brackets), renders a signable PDF with deterministic header/footer and version hash, writes it to disk, and records renderedPdfPath on the contract.",
      inputSchema: {
        contractId: z.string().trim().min(1),
        bracketsOverride: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Optional bracket overrides merged on top of the stored brackets."),
        outputPath: z.string().trim().min(1).optional().describe("Optional explicit output file path for the PDF."),
      },
      annotations: WRITE,
    },
    ({ contractId, bracketsOverride, outputPath }) =>
      runTool(async () => {
        const contract = getContract(contractId);
        if (!contract) {
          throw new Error(`Contract not found: ${contractId}`);
        }
        if (!contract.sourceMd) {
          throw new Error(`Contract ${contractId} has no source Markdown to render`);
        }
        const engagement = getEngagement(contract.engagementId);
        const mergedBrackets = { ...contract.brackets, ...(bracketsOverride ?? {}) };
        const compiled = compileContractMarkdownOrThrow(contract.sourceMd, { values: mergedBrackets });
        const rendered = await renderContractPdf(compiled.markdown, {
          title: contract.title,
          version: contract.version,
        });

        const destDir = join(defaultContractsArchiveDir(), slugify(engagement?.clientName ?? contract.engagementId));
        mkdirSync(destDir, { recursive: true });
        const pdfPath = outputPath ?? join(destDir, `${slugify(contract.title)}-v${contract.version}.pdf`);
        writeFileSync(pdfPath, rendered.pdfBuffer);

        const updated = updateContract(contract.id, {
          brackets: mergedBrackets,
          renderedPdfPath: pdfPath,
        });

        return {
          contract: updated,
          pdfPath,
          contentHash: rendered.contentHash,
          byteLength: rendered.pdfBuffer.byteLength,
        };
      }),
  );

  server.registerTool(
    "send_contract_for_signature",
    {
      title: "Send a contract for e-signature",
      description:
        "Compiles/renders the contract PDF if needed (refusing unresolved brackets) and dispatches it via DocuSeal (when provider='docuseal' and DOCUSEAL_BASE_URL + DOCUSEAL_API_KEY are configured) or the manual fallback. While outreach approval is on, DocuSeal is refused unless the owner allowed contracts: leave it for the owner to send.",
      inputSchema: {
        contractId: z.string().trim().min(1),
        provider: z.enum(["docuseal", "manual"]).default("manual"),
        signers: z
          .array(
            z.object({
              name: z.string().trim().min(1),
              email: z.string().trim().email(),
              role: z.string().trim().optional(),
            }),
          )
          .min(1),
        message: z.string().trim().optional(),
      },
      annotations: WRITE_OPEN_WORLD,
    },
    ({ contractId, provider, signers, message }) =>
      runTool(async () => {
        let esignProvider;
        if (provider === "docuseal") {
          const baseUrl = process.env.DOCUSEAL_BASE_URL ?? "";
          const apiKey = process.env.DOCUSEAL_API_KEY ?? "";
          if (!baseUrl || !apiKey) {
            throw new Error("DocuSeal provider requires DOCUSEAL_BASE_URL and DOCUSEAL_API_KEY environment variables");
          }
          esignProvider = new DocuSealESignProvider({ baseUrl, apiKey });
        } else {
          esignProvider = new ManualESignProvider();
        }
        return sendContractForSignature(contractId, esignProvider, { signers, message });
      }),
  );

  server.registerTool(
    "log_engagement_time",
    {
      title: "Log retainer time entry",
      description:
        "Records hours worked against an engagement for a YYYY-MM billing period and returns the updated retainer burn summary.",
      inputSchema: {
        engagementId: z.string().trim().min(1),
        hours: z.number().positive(),
        periodYm: z
          .string()
          .regex(/^\d{4}-\d{2}$/, "Expected YYYY-MM")
          .optional()
          .describe("Billing period (defaults to current UTC YYYY-MM)."),
        category: z.enum(TIME_ENTRY_CATEGORIES).default("maintenance"),
        billableMode: z.enum(BILLABLE_MODES).default("included"),
        summary: z.string().trim().min(1).max(1000),
        source: z.string().trim().optional(),
      },
      annotations: WRITE,
    },
    ({ engagementId, hours, periodYm, category, billableMode, summary, source }) =>
      runTool(() => {
        const engagement = getEngagement(engagementId);
        if (!engagement) {
          throw new Error(`Engagement not found: ${engagementId}`);
        }
        const resolvedPeriod = periodYm ?? new Date().toISOString().slice(0, 7);
        const entry = logTimeEntry({
          engagementId,
          periodYm: resolvedPeriod,
          hours,
          category,
          billableMode,
          summary,
          source: source ?? "mcp",
        });
        const retainerBurn = getRetainerBurn(engagementId, resolvedPeriod);
        return { entry, retainerBurn };
      }),
  );

  server.registerTool(
    "list_invoices",
    {
      title: "List invoices",
      description:
        "Lists invoices in the canonical invoice ledger, optionally filtered by engagementId, periodYm, status, or provider.",
      inputSchema: {
        engagementId: z.string().trim().min(1).optional(),
        periodYm: z
          .string()
          .regex(/^\d{4}-\d{2}$/, "Expected YYYY-MM")
          .optional(),
        status: z.enum(INVOICE_STATUSES).optional(),
        provider: z.enum(INVOICE_PROVIDERS).optional(),
      },
      annotations: READ_ONLY,
    },
    ({ engagementId, periodYm, status, provider }) =>
      runTool(() => {
        const all = listInvoices({ engagementId, periodYm, status });
        const invoices = provider ? all.filter((inv) => inv.provider === provider) : all;
        return { count: invoices.length, invoices };
      }),
  );

  server.registerTool(
    "sync_invoices",
    {
      title: "Sync invoices and run drift reconciliation",
      description:
        "Syncs invoices for an engagement from Stripe (when provider='stripe' and STRIPE_API_KEY is set) or the manual ledger, optionally stages a human-gated monthly draft invoice on billing_day (never auto-sends), and updates drift flags.",
      inputSchema: {
        engagementId: z.string().trim().min(1),
        provider: z.enum(["stripe", "manual"]).default("manual"),
        customerId: z.string().trim().optional().describe("Stripe customer ID (optional)."),
        periodYm: z
          .string()
          .regex(/^\d{4}-\d{2}$/, "Expected YYYY-MM")
          .optional(),
        draftIfBillingDay: z.boolean().optional().describe("Stage a human-gated draft invoice if today is billing_day."),
        forceDraft: z.boolean().optional().describe("Stage a human-gated draft invoice regardless of billing_day."),
      },
      annotations: { ...WRITE_OPEN_WORLD, idempotentHint: true },
    },
    ({ engagementId, provider, customerId, periodYm, draftIfBillingDay, forceDraft }) =>
      runTool(async () => {
        let billingProvider;
        if (provider === "stripe") {
          const apiKey = process.env.STRIPE_API_KEY ?? "";
          if (!apiKey) {
            throw new Error("Stripe billing provider requires STRIPE_API_KEY environment variable");
          }
          billingProvider = new StripeBillingProvider({ apiKey });
        } else {
          billingProvider = new ManualBillingProvider();
        }
        return syncEngagementInvoices(engagementId, billingProvider, {
          customerId,
          periodYm,
          draftIfBillingDay,
          forceDraft,
        });
      }),
  );

  server.registerTool(
    "check_retainer_burn",
    {
      title: "Check retainer hour-cap burn",
      description:
        "Returns hours logged vs monthly_hours_cap, warning level (ok, warning_75, critical_95, exceeded), time entries, and drift findings for an engagement.",
      inputSchema: {
        engagementId: z.string().trim().min(1),
        periodYm: z
          .string()
          .regex(/^\d{4}-\d{2}$/, "Expected YYYY-MM")
          .optional()
          .describe("Billing period (defaults to current UTC YYYY-MM)."),
      },
      annotations: READ_ONLY,
    },
    ({ engagementId, periodYm }) =>
      runTool(() => {
        const engagement = getEngagement(engagementId);
        if (!engagement) {
          throw new Error(`Engagement not found: ${engagementId}`);
        }
        const resolvedPeriod = periodYm ?? new Date().toISOString().slice(0, 7);
        const burn = getRetainerBurn(engagementId, resolvedPeriod);
        const entries = listTimeEntries({ engagementId, periodYm: resolvedPeriod });
        const drift = detectEngagementDrift(engagementId, { periodYm: resolvedPeriod });
        return {
          engagementId,
          clientName: engagement.clientName,
          periodYm: resolvedPeriod,
          burn,
          entries,
          driftFindings: drift?.findings ?? [],
        };
      }),
  );
}
