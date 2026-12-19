// The public research gate over MCP (PANT-2754): read the public pages about
// a gig's listing and employer, a funding program or an agency; read the
// saved dossier and whether the gate lets an application through; record the
// owner's audited reason to go ahead without it (a login-walled site).
//
// Pages are fetched only by the SSRF-safe fetcher. A login wall or failed
// read is saved as such, with no facts: nothing is guessed.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { canonicalCompanyKey } from "../../lib/apply/dedupe.js";
import { readRawConfig } from "../../lib/config/save.js";
import {
  bypassResearchGate,
  checkApplicationResearchGate,
  checkResearchGate,
  researchEmployerAndGig,
  researchFundingOpportunity,
  researchOrganization,
  resolveResearchGate,
  type ResearchGateResult,
} from "../../lib/research/public-info.js";
import {
  evaluateScamAlertGate,
  getCounterpartyVerification,
  getCounterpartyVerificationForGig,
} from "../../lib/forensics/counterparty-vet.js";
import { getGig } from "../../lib/store/gigs.js";
import { RESEARCH_SUBJECT_KINDS, type ResearchSubjectKind } from "../../lib/store/research.js";
import type { Config } from "../../lib/types.js";
import { READ_ONLY, runTool, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD } from "../tool-kit.js";

/** Only the gate's own settings, straight from the raw document: nothing here resolves a secret. */
function researchConfig(): Pick<Config, "researchGate"> {
  const raw = readRawConfig() as { researchGate?: Config["researchGate"] } | undefined;
  return { researchGate: raw?.researchGate };
}

/** The gate as a tool returns it: the decision, then the dossier. */
export function researchSummary(gate: ResearchGateResult) {
  const { dossier, ...decision } = gate;
  return { ...decision, dossier };
}

/**
 * Whether the gig behind an outreach has fresh public research, without the
 * dossier itself: what warm-lead outreach shows next to its plan. It informs,
 * it never refuses: a warm note is not an application.
 */
export function researchCheckFor(gigKey: string) {
  const { dossier, ...decision } = checkApplicationResearchGate(gigKey, researchConfig());
  return { ...decision, fetchedAt: dossier?.fetchedAt ?? null, facts: dossier?.facts ?? [] };
}

/** The key a subject is stored under: a gig key as given, a company by its canonical name. */
function subjectKeyOf(kind: ResearchSubjectKind, key: string): string {
  if (kind === "company") return canonicalCompanyKey(key) || key;
  if (kind === "agency") return key.trim().toLowerCase();
  return key;
}

function modeFor(kind: ResearchSubjectKind, config: Pick<Config, "researchGate">) {
  const gate = resolveResearchGate(config);
  return kind === "funding_opportunity" ? gate.fundingOutreachMode : gate.applicationsMode;
}

function gateFor(kind: ResearchSubjectKind, key: string, config: Pick<Config, "researchGate">): ResearchGateResult {
  return kind === "gig" ? checkApplicationResearchGate(key, config) : checkResearchGate(kind, subjectKeyOf(kind, key), modeFor(kind, config));
}

const subjectKind = z.enum(RESEARCH_SUBJECT_KINDS)
  .describe('"gig" (a gig key: its listing and employer), "company" or "agency" (a name), "funding_opportunity" (a program slug).');
const subjectKey = z.string().trim().min(1).max(500);
const urls = z.array(z.url({ protocol: /^https?$/ }).max(4000)).max(10);

export function registerResearchTools(server: McpServer): void {
  server.registerTool("research_public_info", {
    title: "Research public pages before applying",
    description:
      "Reads the public pages about a subject with the SSRF-safe fetcher and saves a dossier: for a gig, its live listing plus same-origin careers/FAQ/policy links (a published per-employer application cap is saved as a research policy, live pay text is checked for unit mismatches); for a funding program, its status, deadline, match requirement and contacts, flagged where they contradict what is stored. A login wall is saved as blocked-login with no facts. Returns the dossier and whether the research gate now lets the application through.",
    inputSchema: {
      subjectKind,
      subjectKey,
      urls: urls.optional().describe("Public pages to read. Required for company, agency and funding_opportunity (the first is the program page); for a gig, extra pages besides its listing, e.g. the employer's careers FAQ."),
      storedStatus: z.string().trim().max(40).optional().describe("funding_opportunity: the status gigradar has stored, to flag a contradiction."),
      storedDeadline: z.string().trim().max(40).optional().describe("funding_opportunity: the stored deadline (ISO date), to flag a contradiction."),
    },
    annotations: WRITE_OPEN_WORLD,
  }, ({ subjectKind: kind, subjectKey: key, urls: pages, storedStatus, storedDeadline }) =>
    runTool(async () => {
      const config = researchConfig();
      let run;
      if (kind === "gig") {
        if (!getGig(key)) throw new Error(`research_public_info: no gig found with key "${key}"`);
        run = await researchEmployerAndGig(key, { config, extraUrls: pages });
      } else if (kind === "funding_opportunity") {
        const [sourceUrl, ...extraUrls] = pages ?? [];
        if (!sourceUrl) throw new Error("research_public_info: give the program's public page in urls.");
        run = await researchFundingOpportunity({ slug: key, sourceUrl, extraUrls, stored: { status: storedStatus, deadlineAt: storedDeadline } }, { config });
      } else {
        run = await researchOrganization(kind, key, pages ?? [], { config });
      }
      return { ...run, gate: researchSummary(gateFor(kind, key, config)) };
    }));

  server.registerTool("get_research_dossier", {
    title: "Read a public research dossier",
    description:
      "The saved public research for a subject (status, pages read, facts with their evidence, warnings, any bypass reason, expiry) and whether the research gate lets an application or outreach through now, with the next step when it does not.",
    inputSchema: { subjectKind, subjectKey },
    annotations: READ_ONLY,
  }, ({ subjectKind: kind, subjectKey: key }) => runTool(() => {
    const raw = readRawConfig() as { researchGate?: Config["researchGate"]; scamAlerts?: Config["scamAlerts"] } | undefined;
    const summary = researchSummary(gateFor(kind, key, { researchGate: raw?.researchGate }));
    const gig = kind === "gig" ? getGig(key) : undefined;
    const verification = gig
      ? getCounterpartyVerificationForGig(gig)
      : getCounterpartyVerification(subjectKeyOf(kind, key));
    const scamGate = evaluateScamAlertGate(verification, { scamAlerts: raw?.scamAlerts });
    return {
      ...summary,
      ...(scamGate.warning ? { scamAlert: scamGate.warning } : {}),
    };
  }));

  server.registerTool("bypass_research_gate", {
    title: "Go ahead without public research",
    description:
      "Records the owner's reason to apply or reach out without a verified dossier, e.g. the site needs a login and the owner read it themselves. The reason is kept on the dossier as the audit trail and expires with researchGate.cacheTtlHours. A company bypass covers that employer's gigs. Use only a reason the owner gave.",
    inputSchema: {
      subjectKind,
      subjectKey,
      reason: z.string().trim().min(5).max(1000),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ subjectKind: kind, subjectKey: key, reason }) =>
    runTool(() => {
      const config = researchConfig();
      bypassResearchGate(kind, subjectKeyOf(kind, key), reason, { config });
      return researchSummary(gateFor(kind, key, config));
    }));
}
