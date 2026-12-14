import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  FUNDING_APP_STAGES,
  FUNDING_DECISIONS,
  FUNDING_EFFORT_RATINGS,
  FUNDING_GOALS,
  FUNDING_JURISDICTIONS,
  FUNDING_KINDS,
  FUNDING_ODDS_RATINGS,
  FUNDING_OPP_STATUSES,
  FUNDING_PREREQ_CATEGORIES,
  FUNDING_PREREQ_STATUSES,
  getFundingOpportunity,
  getFundingProfile,
  listFundingApplications,
  listFundingOpportunities,
  listFundingPrereqs,
  recordFundingDecision,
  saveFundingProfile,
  startFundingApplication,
  suggestFundingOptions,
  updateFundingApplication,
  upsertFundingOpportunity,
  upsertFundingPrereq,
} from "../../lib/store/funding.js";
import { notFound, READ_ONLY, runTool, WRITE, WRITE_IDEMPOTENT } from "../tool-kit.js";

const text = z.string().trim().min(1);
const dateStr = z.string().trim().min(4);

const personInput = z.object({
  id: z.number().int().positive().optional(),
  name: text.optional(),
  role: text.optional(),
  company: text.optional(),
  notes: text.optional(),
  handles: z.array(z.object({ channel: text, handle: text })).optional(),
});

const checklistItem = z.object({
  label: text,
  done: z.boolean(),
  note: z.string().optional(),
});

export function registerFundingTools(server: McpServer): void {
  server.registerTool("get_funding_profile", {
    title: "Get business funding profile",
    description: "Read the stored business entity profile, NAICS codes, active project tracks, and match-capital parameters used for funding evaluation.",
    inputSchema: {},
    annotations: READ_ONLY,
  }, () => runTool(() => getFundingProfile()));

  server.registerTool("save_funding_profile", {
    title: "Save business funding profile",
    description: "Create or update the local business profile (location, entity type, headcount, NAICS codes, project tracks, available match cash) used to score grants, loans, tax credits, and GovCon programs.",
    inputSchema: {
      businessName: text,
      entityType: text.nullable().optional(),
      state: text.nullable().optional(),
      county: text.nullable().optional(),
      city: text.nullable().optional(),
      headcount: z.number().int().nonnegative().nullable().optional(),
      annualRevenueBand: text.nullable().optional(),
      naicsCodes: z.array(text).optional(),
      certifications: z.array(text).optional(),
      tracks: z.array(z.object({
        id: text,
        name: text,
        description: z.string().optional(),
        tags: z.array(text).optional(),
      })).optional(),
      availableMatchCash: z.number().nonnegative().nullable().optional(),
      notes: z.string().nullable().optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (input) => runTool(() => saveFundingProfile(input)));

  server.registerTool("list_funding_opportunities", {
    title: "List funding opportunities",
    description: "List stored government grants, matching funds, SBA/CDFI loans, tax credits, incubators, and GovCon support programs with optional filters. Each row carries the owner's current decision (undecided, pursue, parked, passed) and its reasons.",
    inputSchema: {
      jurisdiction: z.enum(FUNDING_JURISDICTIONS).optional(),
      kind: z.enum(FUNDING_KINDS).optional(),
      status: z.enum(FUNDING_OPP_STATUSES).optional(),
      track: text.optional(),
      includeClosed: z.boolean().optional(),
      query: text.optional(),
    },
    annotations: READ_ONLY,
  }, (input) => runTool(() => listFundingOpportunities(input)));

  server.registerTool("get_funding_opportunity", {
    title: "Get one funding opportunity",
    description: "Read everything needed to discuss whether to go after one funding program: its terms, match and eligibility facts, fit score, missing prerequisites, pursuit status, and every recorded decision with reasons for, reasons against, open questions and what would reopen it.",
    inputSchema: { slug: text.describe("The `slug` from list_funding_opportunities.") },
    annotations: READ_ONLY,
  }, ({ slug }) => runTool(() => {
    const detail = getFundingOpportunity(slug);
    if (!detail) throw notFound("get_funding_opportunity", "funding opportunity", slug);
    return detail;
  }));

  server.registerTool("record_funding_decision", {
    title: "Record a funding decision",
    description: "Record where the owner stands on a funding program (undecided, pursue, parked = not now, passed = no) with the reasons for and against. Appends to the history. Use undecided when writing up the case before the owner has chosen; record pursue, parked or passed only when the owner said so.",
    inputSchema: {
      opportunitySlug: text,
      decision: z.enum(FUNDING_DECISIONS),
      summary: text.describe("One or two sentences: why this is the decision."),
      reasonsFor: z.array(text).optional(),
      reasonsAgainst: z.array(text).optional(),
      openQuestions: z.array(text).optional().describe("Facts still missing that could change the decision."),
      revisitWhen: text.nullable().optional().describe("What would have to change to look at this again."),
      decidedAt: dateStr.nullable().optional(),
    },
    annotations: WRITE,
  }, (input) => runTool(() => recordFundingDecision(input)));

  server.registerTool("upsert_funding_opportunity", {
    title: "Upsert a funding opportunity",
    description: "Add or update a grant, matching fund, loan, tax credit, or GovCon program in the local funding catalog, keyed by its unique slug.",
    inputSchema: {
      slug: text,
      title: text,
      agency: text,
      jurisdiction: z.enum(FUNDING_JURISDICTIONS),
      region: text.nullable().optional(),
      kind: z.enum(FUNDING_KINDS),
      maxAmount: z.number().nonnegative().nullable().optional(),
      minAmount: z.number().nonnegative().nullable().optional(),
      matchPct: z.number().min(0).max(100).nullable().optional(),
      repaymentTerms: z.string().nullable().optional(),
      status: z.enum(FUNDING_OPP_STATUSES).optional(),
      deadlineAt: dateStr.nullable().optional(),
      tracks: z.array(text).optional(),
      requiredPrereqs: z.array(text).optional(),
      eligibilityNotes: z.string().nullable().optional(),
      stackingNotes: z.string().nullable().optional(),
      watchouts: z.string().nullable().optional(),
      sourceUrl: z.url().nullable().optional(),
      oddsRating: z.enum(FUNDING_ODDS_RATINGS).nullable().optional(),
      effortRating: z.enum(FUNDING_EFFORT_RATINGS).nullable().optional(),
      fitOverride: z.number().min(0).max(100).nullable().optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (input) => runTool(() => upsertFundingOpportunity(input)));

  server.registerTool("suggest_funding_options", {
    title: "Suggest best funding options",
    description: "Evaluate and rank stored grants, loans, tax credits, and GovCon programs against the business funding profile and prerequisite readiness for a given goal or track. Programs the owner parked or passed on are not ranked; they come back in setAside with the reason and what would reopen them.",
    inputSchema: {
      goal: z.enum(FUNDING_GOALS).optional(),
      track: text.optional(),
      jurisdiction: z.enum(FUNDING_JURISDICTIONS).optional(),
      includeClosed: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: READ_ONLY,
  }, (input) => runTool(() => suggestFundingOptions(input)));

  server.registerTool("list_funding_prereqs", {
    title: "List funding readiness prerequisites",
    description: "List reusable compliance, registration, tax, certification, and partner readiness items (such as SAM.gov UEI, E-Verify, NAICS, or licenses) and their statuses.",
    inputSchema: {},
    annotations: READ_ONLY,
  }, () => runTool(() => listFundingPrereqs()));

  server.registerTool("upsert_funding_prereq", {
    title: "Upsert a funding prerequisite",
    description: "Record or update the status, expiration date, or notes for a reusable funding readiness prerequisite keyed by code.",
    inputSchema: {
      code: text,
      title: text,
      category: z.enum(FUNDING_PREREQ_CATEGORIES),
      status: z.enum(FUNDING_PREREQ_STATUSES).optional(),
      expiresAt: dateStr.nullable().optional(),
      ownerNote: z.string().nullable().optional(),
      url: z.url().nullable().optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (input) => runTool(() => upsertFundingPrereq(input)));

  server.registerTool("list_funding_applications", {
    title: "List active funding applications",
    description: "List tracked grant, loan, tax-credit, or GovCon pursuits along with checklists, follow-up dates, and linked advisor/lender contacts.",
    inputSchema: {
      stage: z.enum(FUNDING_APP_STAGES).optional(),
    },
    annotations: READ_ONLY,
  }, (input) => runTool(() => listFundingApplications(input)));

  server.registerTool("start_funding_application", {
    title: "Start a funding application",
    description: "Create or update an active pursuit for a stored funding opportunity, auto-populating prerequisite checklist items and linking advisor or program-officer contacts.",
    inputSchema: {
      opportunitySlug: text.optional(),
      opportunityId: z.number().int().positive().optional(),
      stage: z.enum(FUNDING_APP_STAGES).optional(),
      track: text.nullable().optional(),
      requestedAmount: z.number().nonnegative().nullable().optional(),
      checklist: z.array(checklistItem).optional(),
      draftNotes: z.string().nullable().optional(),
      nextAction: z.string().nullable().optional(),
      followUpAt: dateStr.nullable().optional(),
      submittedAt: dateStr.nullable().optional(),
      people: z.array(personInput).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ people, ...input }) => runTool(() =>
    startFundingApplication({
      ...input,
      people: people?.map(({ company, ...p }) => ({ ...p, company: company ? { name: company } : undefined })),
    })));

  server.registerTool("update_funding_application", {
    title: "Update a funding application",
    description: "Advance stage, update checklist items, record draft notes or follow-up dates, and attach advisor contacts to an existing funding pursuit.",
    inputSchema: {
      id: z.number().int().positive(),
      stage: z.enum(FUNDING_APP_STAGES).optional(),
      track: text.nullable().optional(),
      requestedAmount: z.number().nonnegative().nullable().optional(),
      checklist: z.array(checklistItem).optional(),
      draftNotes: z.string().nullable().optional(),
      nextAction: z.string().nullable().optional(),
      followUpAt: dateStr.nullable().optional(),
      submittedAt: dateStr.nullable().optional(),
      addPeople: z.array(personInput).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, addPeople, ...input }) => runTool(() =>
    updateFundingApplication(id, {
      ...input,
      addPeople: addPeople?.map(({ company, ...p }) => ({ ...p, company: company ? { name: company } : undefined })),
    })));
}
