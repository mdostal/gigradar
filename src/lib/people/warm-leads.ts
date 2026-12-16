import { outboundProfile, requireSafeOutbound, verifyOutboundDraft, type Replacement } from "../outbound/sanitize.js";
import { outboundSettings } from "../outbound/settings.js";
// Warm leads (#391), the layer above src/lib/store/warm-leads.ts: finding
// the people the owner could reach out to about an active gig, asking the
// owner how they know each one, and turning that into outreach options
// calibrated to the relationship.
//
// Nothing here sends anything, and nothing here makes up a relationship:
// the options only use what the owner said (how they know the person, how
// warm it is, what they share, what they want) and what is on record about
// the gig. Where a draft needs a personal line, it carries a [[...]]
// placeholder built from the owner's words, and approveWarmOutreach()
// refuses a message that still has one. The owner approves one exact
// message before anyone may send it (see the store module).
import {
  approveWarmOutreach as approveInStore,
  companiesForApplication,
  getPerson,
  getRelationshipContext,
  getWarmLead,
  listApplications,
  listPeople,
  upsertWarmLead,
  type DbOption,
  type RelationshipContext,
  type WarmLead,
  type WarmOutreachApproach,
  type WarmOutreachApproval,
} from "../store/index.js";
import type { MemoryConfig } from "../types.js";
import { applicationLabel, loadRelationshipHistory, relationshipHistoryBlock, type HistoryCitation } from "./index.js";

/** Relations to an application that make someone part of its hiring team. */
export const HIRING_TEAM_RELATIONS = new Set(["recruiter", "hiring-manager", "interviewer", "referrer"]);
/** Application stages after which a gig is no longer worth an outreach. */
const CLOSED_STAGES = new Set(["rejected", "withdrawn", "expired", "ghosted"]);
const PLACEHOLDER = /\[\[[^\]]*\]\]/;

export interface RelationshipQuestion {
  field: "howKnown" | "warmthTier" | "sharedContext" | "desiredOutcome";
  /** The owner must answer this before an outreach is planned. */
  required: boolean;
  question: string;
  options?: readonly string[];
}

/** What to ask the owner about this lead that is not on record yet. */
export function relationshipQuestions(lead: Pick<WarmLead, "personName" | "relationship" | "desiredOutcome" | "viaPersonId">, opts: DbOption = {}): RelationshipQuestion[] {
  const { relationship } = lead;
  const name = lead.personName;
  const indirect = relationship.connectionDegree !== null && relationship.connectionDegree > 1;
  const via = lead.viaPersonId === null ? undefined : getPerson(lead.viaPersonId, opts)?.name;
  const questions: RelationshipQuestion[] = [];
  if (relationship.howKnown === null) {
    questions.push({
      field: "howKnown",
      required: true,
      question: indirect
        ? `You are not directly connected to ${name}. ${via ? `You both know ${via}: how well do you know them, and would they introduce you?` : "Who do you both know, and how well do you know that person?"}`
        : `How do you know ${name}? (where you met, worked or studied together, and roughly when)`,
    });
  }
  if (relationship.warmthTier === null) {
    questions.push({
      field: "warmthTier",
      required: true,
      question: `How warm is it with ${name}? close (would gladly help), warm (friendly, in touch now and then), acquaintance (met a few times), dormant (were close, not in touch for years), never-met.`,
      options: ["close", "warm", "acquaintance", "dormant", "never-met"],
    });
  }
  if (relationship.sharedContext === null) {
    questions.push({ field: "sharedContext", required: false, question: `Anything you and ${name} share that is worth mentioning: a past team or project, a school, a community?` });
  }
  if (lead.desiredOutcome === null) {
    questions.push({
      field: "desiredOutcome",
      required: false,
      question: `What do you want from reaching out to ${name}: a referral, an intro to the hiring manager, a read on the team, or just to reconnect?`,
    });
  }
  return questions;
}

export interface WarmLeadView extends WarmLead {
  application: { title: string; company: string | null } | null;
  /** Open questions for the owner; the required ones block planning. */
  questions: RelationshipQuestion[];
}

function view(lead: WarmLead, opts: DbOption): WarmLeadView {
  return { ...lead, application: applicationLabel(lead.gigKey, opts) ?? null, questions: relationshipQuestions(lead, opts) };
}

/** Gig keys worth looking for warm leads on: applications on record that are still open. */
export function activeGigKeys(opts: DbOption = {}): string[] {
  return listApplications(opts).filter((application) => !CLOSED_STAGES.has(application.stage)).map((application) => application.gigKey);
}

export interface DetectedWarmLeads {
  gigKey: string;
  application: { title: string; company: string | null } | null;
  leads: WarmLeadView[];
}

/**
 * Finds the warm leads for each gig (default: every open application):
 * the hiring team on record for it (recruiter, hiring manager, interviewer,
 * referrer), and anyone at one of its companies who is a 1st, 2nd or 3rd
 * degree connection (recordNetworkConnection()). Each becomes a warm lead,
 * once; a lead already there keeps its status and plan. Leads the owner has
 * not described yet come back with the questions to ask them.
 */
export function detectWarmLeads(input: { gigKeys?: string[] } = {}, opts: DbOption & { now?: string } = {}): DetectedWarmLeads[] {
  const gigKeys = [...new Set(input.gigKeys ?? activeGigKeys(opts))];
  return gigKeys.map((gigKey) => {
    const found = new Map<number, string>();
    for (const person of listPeople({ gigKey }, opts)) {
      const relation = person.applications.find((a) => a.gigKey === gigKey)?.relation ?? "contact";
      if (HIRING_TEAM_RELATIONS.has(relation) || getRelationshipContext(person.id, opts).connectionDegree !== null) found.set(person.id, relation);
    }
    for (const company of companiesForApplication(gigKey, opts)) {
      for (const person of listPeople({ companyId: company.id }, opts)) {
        if (found.has(person.id)) continue;
        if (getRelationshipContext(person.id, opts).connectionDegree !== null) found.set(person.id, "connection");
      }
    }
    const leads = [...found].map(([personId, relation]) => view(upsertWarmLead({ personId, gigKey, relation, source: "detect" }, opts), opts));
    return { gigKey, application: applicationLabel(gigKey, opts) ?? null, leads };
  });
}

export interface OutreachOption {
  approach: WarmOutreachApproach;
  label: string;
  /** Why this fits the relationship. */
  why: string;
  /** How to write it for this relationship. */
  guidance: string[];
  /** A comfortable upper bound for the message, in characters. */
  maxLength: number;
  /** A starting draft. [[...]] marks a line the owner writes in their own words; it must be replaced before approval. */
  draft: string;
  warnings: string[];
  sanitizedChanges: Replacement[];
}

export interface WarmOutreachPlan {
  lead: WarmLeadView;
  /** False while required questions are open: ask the owner first, then plan again. */
  ready: boolean;
  /** Best fit first. Empty while the owner's context is missing. */
  options: OutreachOption[];
  /** What is on record about the people and company behind the gig, to cite when refining a draft. */
  citations: HistoryCitation[];
  /** The same history as an untrusted-data prompt block, for an agent refining a draft. */
  historyBlock: string | null;
  approvalRequired: string;
}

const APPROVAL_REQUIRED =
  "Nothing has been sent. Show the owner these options; send nothing and request no connection until the owner approves one exact message (approve_warm_outreach), then record it as sent only after it went out.";

const LABELS: Record<WarmOutreachApproach, string> = {
  "referral-ask": "Ask for a referral",
  "recruiter-ping": "Note to the hiring team",
  "soft-reconnect": "Reconnect first, ask later",
  "second-degree-connect": "Connection request with a short note",
};

const MAX_LENGTH: Record<WarmOutreachApproach, number> = {
  "referral-ask": 900,
  "recruiter-ping": 600,
  "soft-reconnect": 500,
  // Short enough for a connection-request note.
  "second-degree-connect": 280,
};

/** Approaches for this relationship, best fit first, each with why. */
export function chooseApproaches(lead: Pick<WarmLead, "relation" | "approach" | "desiredOutcome">, relationship: RelationshipContext): Array<{ approach: WarmOutreachApproach; why: string }> {
  const picks: Array<{ approach: WarmOutreachApproach; why: string }> = [];
  const add = (approach: WarmOutreachApproach, why: string): void => {
    if (!picks.some((p) => p.approach === approach)) picks.push({ approach, why });
  };
  const tier = relationship.warmthTier;
  const indirect = (relationship.connectionDegree ?? 1) > 1 || tier === "never-met";
  const hiringTeam = HIRING_TEAM_RELATIONS.has(lead.relation) && lead.relation !== "referrer";

  if (lead.approach) add(lead.approach, "The approach the owner chose for this lead.");
  if (hiringTeam) add("recruiter-ping", `They are the ${lead.relation} for this gig, so a short, direct note about the role is expected.`);
  if (indirect) {
    add("second-degree-connect", "You are not directly connected, so a brief connection request that names what you share comes before any ask.");
  } else if (tier === "close" || tier === "warm") {
    add("referral-ask", `The relationship is ${tier}, so asking directly for a referral is reasonable.`);
    add("soft-reconnect", "A lighter touch if you would rather catch up before asking.");
  } else {
    add("soft-reconnect", `The relationship is ${tier ?? "unclear"}, so reconnect first and ask only once they reply.`);
    add("referral-ask", "Only after they reply: a referral ask out of the blue reads as cold.");
  }
  const wanted = lead.desiredOutcome?.toLowerCase() ?? "";
  const preferred: WarmOutreachApproach | undefined = /referr/.test(wanted) ? "referral-ask" : /reconnect|catch up/.test(wanted) ? "soft-reconnect" : undefined;
  if (preferred && !lead.approach) {
    const index = picks.findIndex((p) => p.approach === preferred);
    if (index > 0) picks.unshift(...picks.splice(index, 1));
  }
  return picks;
}

function guidanceFor(approach: WarmOutreachApproach, relationship: RelationshipContext, desiredOutcome: string | null): string[] {
  const lines: string[] = [];
  const tier = relationship.warmthTier;
  if (tier === "close") lines.push("Write the way you normally talk to them; skip the formal preamble.");
  if (tier === "warm") lines.push("Friendly and brief; one line of catching up, then the point.");
  if (tier === "acquaintance") lines.push("Remind them where you met in the first line; keep the ask small.");
  if (tier === "dormant") lines.push("Acknowledge the time that has passed; lead with interest in them, not the ask.");
  if (tier === "never-met") lines.push("Name the person or context you share; make no ask beyond connecting.");
  if (approach === "referral-ask") lines.push("Make it easy to say yes or no, and offer a short blurb and your resume.");
  if (approach === "recruiter-ping") lines.push("Name the role, say why you fit in one sentence, and ask for a short call.");
  if (approach === "soft-reconnect") lines.push("Ask about them; mention the gig only in passing.");
  if (approach === "second-degree-connect") lines.push("Keep it to two sentences; a connection request has little room.");
  if (desiredOutcome) lines.push(`Aim for: ${desiredOutcome}.`);
  return lines;
}

function draftFor(approach: WarmOutreachApproach, lead: WarmLead, application: { title: string; company: string | null } | null, applied: boolean, via: string | undefined): string {
  const first = lead.personName.trim().split(/\s+/)[0] ?? lead.personName;
  const context = lead.relationship.sharedContext ?? lead.relationship.howKnown ?? "how you know each other";
  const personal = `[[personal line, in your words: ${context}]]`;
  const role = application ? `the ${application.title} role${application.company ? ` at ${application.company}` : ""}` : "a role on your team";
  const place = application?.company ?? "your company";
  switch (approach) {
    case "referral-ask":
      return `Hi ${first},\n\n${personal}\n\nI'm ${applied ? "applying for" : "looking at"} ${role} and would value your take on the team. If you think I'd be a good fit, would you be open to referring me? I'm happy to send a short blurb and my resume to make it easy, and no pressure at all if the timing isn't right.\n\nThanks,`;
    case "recruiter-ping":
      return `Hi ${first},\n\n${personal}\n\nI ${applied ? "applied for" : "came across"} ${role} and would love to learn more about what the team needs and share how my background fits. Would you have 15 minutes in the next week or two?\n\nThanks,`;
    case "soft-reconnect":
      return `Hi ${first},\n\n${personal}\n\nIt's been a while, and I'd love to catch up. What are you working on these days? I'm exploring my next engagement and ${place} came up, so I'd also value your read on it if you have one.`;
    case "second-degree-connect":
      return `Hi ${first}, ${via ? `we both know ${via}. ` : ""}${personal} I'm exploring ${role} and would be glad to connect.`;
  }
}

/**
 * Outreach options for one warm lead, calibrated to how the owner knows the
 * person. While the owner has not said how they know them (and how warm it
 * is) there are no options, only the questions to ask. Reads only; sends
 * nothing.
 */
function outreachDestination(lead: WarmLead, channel: string, opts: DbOption) {
  const person = getPerson(lead.viaPersonId ?? lead.personId, opts);
  const settings = outboundSettings();
  const addresses = person?.handles.filter(h => h.channel === channel || (!channel && h.channel === "email")) ?? [];
  const strict = addresses.some(({ handle }) => outboundProfile({ recipient: handle, ...settings }) === "ascii-strict");
  return { ...settings, platform: strict ? "ascii-strict" : channel, recipient: channel };
}

export async function planWarmOutreach(leadId: number, opts: DbOption & { config?: MemoryConfig | null } = {}): Promise<WarmOutreachPlan> {
  const lead = getWarmLead(leadId, opts);
  if (!lead) throw new Error(`warm leads: no warm lead with id ${leadId}`);
  const leadView = view(lead, opts);
  const history = await loadRelationshipHistory(lead.gigKey, { db: opts.db, config: opts.config });
  const base = { lead: leadView, citations: history.citations, historyBlock: relationshipHistoryBlock(history) ?? null, approvalRequired: APPROVAL_REQUIRED };
  if (lead.status === "needs-context") return { ...base, ready: false, options: [] };
  const applied = listApplications(opts).some((application) => application.gigKey === lead.gigKey);
  const via = lead.viaPersonId === null ? undefined : getPerson(lead.viaPersonId, opts)?.name;
  const destination = outreachDestination(lead, lead.channel ?? "", opts);
  const options = chooseApproaches(lead, lead.relationship).map(({ approach, why }) => {
    const checked = verifyOutboundDraft({ ...destination, body: draftFor(approach, lead, leadView.application, applied, via) });
    return {
      approach, label: LABELS[approach], why,
      guidance: guidanceFor(approach, lead.relationship, lead.desiredOutcome),
      maxLength: MAX_LENGTH[approach],
      draft: checked.body, warnings: checked.warnings, sanitizedChanges: checked.sanitizedChanges,
    };
  });
  return { ...base, ready: true, options };
}

/** Records the owner's approval of one exact message; refuses a draft whose [[...]] placeholders were not replaced. */
export function approveWarmOutreach(leadId: number, approval: WarmOutreachApproval, opts: DbOption & { now?: string } = {}): WarmLead {
  if (PLACEHOLDER.test(approval.message)) throw new Error("warm leads: replace every [[...]] placeholder with the owner's own words before approving");
  const lead = getWarmLead(leadId, opts);
  if (!lead) throw new Error(`warm leads: no warm lead with id ${leadId}`);
  const checked = verifyOutboundDraft({ ...outreachDestination(lead, approval.channel, opts), body: approval.message });
  requireSafeOutbound(checked.warnings);
  if (checked.sanitizedChanges.length) throw new Error("warm leads: normalize the message and review the exact wording before approval");
  return approveInStore(leadId, approval, opts);
}
