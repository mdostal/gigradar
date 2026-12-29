// Warm leads (#391): the connections and hiring-team contacts behind an
// active gig, what the owner says about how they know each one, and
// outreach options calibrated to that relationship, with the public research
// check for the gig behind it (PANT-2754). None of these tools sends a
// message or a connection request: the owner approves one exact message
// (approve_warm_outreach), sends it themselves or has the agent send it by
// its own means (with outreach approval on, only what release_outreach
// returns), and record_warm_outreach_sent records that.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { approveWarmOutreach, detectWarmLeads, planWarmOutreach } from "../../lib/people/warm-leads.js";
import {
  listWarmLeads, recordNetworkConnection, recordWarmLeadOutcome, recordWarmOutreachSent, setRelationshipContext,
  updateWarmLeadPlan, upsertWarmLead, WARM_LEAD_FOLLOW_UP_DAYS, WARM_LEAD_OUTCOMES, WARM_LEAD_STATUSES, WARM_OUTREACH_APPROACHES, WARMTH_TIERS,
} from "../../lib/store/index.js";
import { currentApproval } from "../../lib/outreach/marker.js";
import { researchCheckFor } from "./research.js";
import { DEFAULT_LIST_LIMIT, gigKeySchema, listCursorSchema, listLimitSchema, paginateList, READ_ONLY, runTool, WRITE_IDEMPOTENT } from "../tool-kit.js";

const text = z.string().trim().min(1);
const date = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const degree = z.union([z.literal(1), z.literal(2), z.literal(3)]);
/** How an approved message may go out: with outreach approval on, this tool's approval alone doesn't allow it (PANT-3743). */
export function warmOutreachNextStep(): string {
  try {
    if (!currentApproval().on) return "It may be sent now, exactly as approved. Then call record_warm_outreach_sent.";
  } catch (e) {
    return `Do not send it. ${e instanceof Error ? e.message : e}`;
  }
  return "Do not send it yet: the owner has to approve it with a passkey. File it with file_outreach, and send only what release_outreach returns with released=true. Then call record_outreach_result and record_warm_outreach_sent.";
}

const NO_SEND = "This tool sends nothing and requests no connection.";

export function registerWarmLeadTools(server: McpServer): void {
  server.registerTool("detect_warm_leads", {
    title: "Detect warm leads",
    description: `Find the people the owner could reach out to about active gigs: the hiring team on record (recruiter, hiring manager, interviewer, referrer) and 1st/2nd/3rd-degree connections at the gig's companies. Defaults to every open application. Each becomes a warm lead once; leads the owner has not described yet come back with the questions to ask them. ${NO_SEND}`,
    inputSchema: { gig_keys: z.array(gigKeySchema).optional() },
    annotations: WRITE_IDEMPOTENT,
  }, ({ gig_keys }) => runTool(() => detectWarmLeads({ gigKeys: gig_keys })));

  server.registerTool("record_network_connection", {
    title: "Record a network connection",
    description: `Record someone from the owner's network (for example a LinkedIn connection seen on a company page) with their connection degree. The same person is never stored twice: a matching LinkedIn profile, handle, or name at the same company updates the existing person, and the degree only ever moves closer. With gig_key it also adds them as a warm lead for that gig. Does not change what the owner said about the relationship. ${NO_SEND}`,
    inputSchema: {
      name: text,
      role: text.optional(),
      company: text.optional(),
      profile_url: z.url().optional().describe("Their LinkedIn profile link; it identifies the person across captures."),
      degree,
      source: text.describe('Where the connection was seen: "linkedin", a board id, "owner".'),
      gig_key: gigKeySchema.optional(),
      relation: text.optional().describe('How they relate to that gig, e.g. "recruiter", "hiring-manager", "colleague". Default "contact".'),
      via_person_id: z.number().int().positive().optional().describe("For a 2nd-degree connection: the person who connects them to the owner."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (args) => runTool(() => {
    const { person, relationship, created } = recordNetworkConnection({
      name: args.name,
      role: args.role,
      company: args.company ? { name: args.company } : undefined,
      profileUrl: args.profile_url,
      degree: args.degree,
      source: args.source,
      gigKey: args.gig_key,
      relation: args.relation,
    });
    const lead = args.gig_key
      ? upsertWarmLead({ personId: person.id, gigKey: args.gig_key, relation: args.relation ?? "contact", viaPersonId: args.via_person_id, source: args.source })
      : undefined;
    // Handles stay out of the result; get_person returns them when asked.
    return { person: { id: person.id, name: person.name, role: person.role, company: person.company?.name ?? null }, relationship, created, lead };
  }));

  server.registerTool("set_relationship_context", {
    title: "Set relationship context",
    description: "Save what the owner said about how they know a person: how they met, how warm it is, what they share, notes, and the connection degree. Only record the owner's own answers, never a guess. A given value replaces the stored one, null clears it, omitted keeps it. Warm leads for this person become ready to plan once how_known and warmth_tier are set.",
    inputSchema: {
      person_id: z.number().int().positive(),
      how_known: text.nullable().optional(),
      warmth_tier: z.enum(WARMTH_TIERS).nullable().optional(),
      shared_context: text.nullable().optional(),
      relationship_notes: text.nullable().optional(),
      connection_degree: degree.nullable().optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (args) => runTool(() => setRelationshipContext(args.person_id, {
    howKnown: args.how_known,
    warmthTier: args.warmth_tier,
    sharedContext: args.shared_context,
    relationshipNotes: args.relationship_notes,
    connectionDegree: args.connection_degree,
  })));

  server.registerTool("list_warm_leads", {
    title: "List warm leads",
    description: `List warm leads with their person, relationship context, status (needs-context, ready, approved, sent, and the outcome) and plan. Filter by gig, person or status. Returns { leads, total, nextCursor } (up to ${DEFAULT_LIST_LIMIT} per page by default; pass cursor from nextCursor to page).`,
    inputSchema: {
      gig_key: gigKeySchema.optional(),
      person_id: z.number().int().positive().optional(),
      statuses: z.array(z.enum(WARM_LEAD_STATUSES)).optional(),
      limit: listLimitSchema,
      cursor: listCursorSchema,
    },
    annotations: READ_ONLY,
  }, (args) =>
    runTool(() => {
      const page = paginateList(
        listWarmLeads({ gigKey: args.gig_key, personId: args.person_id, statuses: args.statuses }),
        { limit: args.limit, cursor: args.cursor },
      );
      return { leads: page.items, total: page.total, nextCursor: page.nextCursor };
    }));

  server.registerTool("suggest_warm_outreach", {
    title: "Plan warm outreach",
    description: `Outreach options for one warm lead, calibrated to how the owner knows the person: a referral ask, a note to the hiring team, a soft reconnect, or a short 2nd-degree connection note, best fit first, each with why, writing guidance and a starting draft. While the owner has not said how they know the person and how warm it is, it returns only the questions to ask (then set_relationship_context). Drafts mark the personal line as [[...]] for the owner's own words; show the options to the owner. research is the public research check for the gig behind the lead (research_public_info reads it); cite only its facts about the employer. ${NO_SEND}`,
    inputSchema: { id: z.number().int().positive() },
    annotations: READ_ONLY,
  }, ({ id }) => runTool(async () => {
    const plan = await planWarmOutreach(id);
    return { ...plan, research: researchCheckFor(plan.lead.gigKey) };
  }));

  server.registerTool("update_warm_lead", {
    title: "Update a warm lead",
    description: "Set the approach, the outcome the owner wants, or the channel for a warm lead, dismiss it, or reopen it (status ready). Changing the plan of an approved lead withdraws the approval. Use outcome to record what happened after it was sent (replied, no-reply, declined, referred); that closes its networking follow-up and adds the reply to the person's timeline.",
    inputSchema: {
      id: z.number().int().positive(),
      approach: z.enum(WARM_OUTREACH_APPROACHES).nullable().optional(),
      desired_outcome: text.nullable().optional(),
      channel: text.nullable().optional(),
      status: z.enum(["dismissed", "ready"]).optional(),
      outcome: z.enum(WARM_LEAD_OUTCOMES).optional(),
      outcome_summary: text.optional().describe("What they said, in a sentence or two."),
      outcome_at: date.optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (args) => runTool(() => {
    const planChanged = args.approach !== undefined || args.desired_outcome !== undefined || args.channel !== undefined || args.status !== undefined;
    let lead = planChanged
      ? updateWarmLeadPlan(args.id, { approach: args.approach, desiredOutcome: args.desired_outcome, channel: args.channel, status: args.status })
      : undefined;
    if (args.outcome) lead = recordWarmLeadOutcome(args.id, args.outcome, { summary: args.outcome_summary, at: args.outcome_at });
    if (!lead) throw new Error("update_warm_lead: nothing to update");
    return lead;
  }));

  server.registerTool("approve_warm_outreach", {
    title: "Approve warm outreach",
    description: `Record that the owner read and approved one exact outreach message for a warm lead. Call this only after the owner explicitly approved this exact text in this conversation, with owner_approved true; never on your own judgment. Every [[...]] placeholder must be replaced first. ${NO_SEND} Before anything is sent, do what 'next' in the answer says.`,
    inputSchema: {
      id: z.number().int().positive(),
      message: text.describe("The message exactly as the owner approved it."),
      approach: z.enum(WARM_OUTREACH_APPROACHES),
      channel: text.describe('How it will go out: "linkedin-message", "linkedin-connect", "email", ...'),
      owner_approved: z.literal(true).describe("True only when the owner explicitly approved this exact message."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (args) => runTool(() => {
    const lead = approveWarmOutreach(args.id, { message: args.message, approach: args.approach, channel: args.channel, ownerApproved: args.owner_approved });
    return { ...lead, research: researchCheckFor(lead.gigKey), next: warmOutreachNextStep() };
  }));

  server.registerTool("record_warm_outreach_sent", {
    title: "Record warm outreach sent",
    description: `Record that the owner-approved outreach went out. Refused unless it was approved, and refused if the message differs from the approved one. Adds the message to the person's timeline and a networking follow-up (default in ${WARM_LEAD_FOLLOW_UP_DAYS} days; follow_up_days null for none). Retrying is safe. ${NO_SEND}`,
    inputSchema: {
      id: z.number().int().positive(),
      sent_at: date.optional(),
      follow_up_days: z.number().int().min(1).max(60).nullable().optional(),
      message: text.optional().describe("The message as sent; must match the approved one."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (args) => runTool(() => recordWarmOutreachSent(args.id, { sentAt: args.sent_at, followUpDays: args.follow_up_days, message: args.message })));
}
