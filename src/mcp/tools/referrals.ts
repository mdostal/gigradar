// MCP tools for refer out (#659): gigs the owner passes on, matched to people
// in their network who agreed to be matched. Nothing here contacts anyone:
// the note to the employer is drafted for the owner to approve and send, and
// a person's name or resume is released only after that person said yes to
// the role and the employer agreed to terms. The rules are
// src/lib/referrals/; the rows are src/lib/store/referrals.ts.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  approveInquiry,
  draftReferralInquiry,
  introductionPacket,
  listReferOut,
  markGigReferOut,
  recordIntroduction,
  recordReferralReply,
  ReferralPersonSchema,
  sharedReferOutList,
  suggestReferOut,
} from "../../lib/referrals/index.js";
import {
  EMPLOYER_STANCES,
  FEE_STATUSES,
  getIntro,
  INTRO_OUTCOMES,
  listReferralPeople,
  recordInquirySent,
  recordRoleConsent,
  REFER_OUT_REASONS,
  removeReferralPerson,
  saveReferralPerson,
  setEmployerReferralPolicy,
  unmarkReferOut,
  updateIntroOutcome,
  withdrawRoleConsent,
} from "../../lib/store/referrals.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";

const gigKey = z.string().trim().min(1).describe("Gig key (sourceId:externalId).");
const personId = z.number().int().positive().describe("Person ID from list_referral_people.");
const when = z.union([z.iso.datetime({ offset: true }), z.iso.date()]);

export function registerReferralTools(server: McpServer) {
  server.registerTool(
    "list_refer_out",
    {
      title: "List gigs marked refer out, with matching people",
      description:
        "Returns the gigs marked 'refer out' with the best matching people for each, scored on the five parts (compensation, the job, " +
        "type of work, company, match) from that person's side, with reasons. People a hard limit excludes (location, remote only) are " +
        "listed apart. Each match says what still stands in the way of sharing that person (their yes to this role, the employer's terms). " +
        "Gigs the owner applied to are left out unless includeApplied; gigs whose employer refuses third-party submissions are skipped.",
      inputSchema: {
        includeApplied: z.boolean().optional().describe("Also show marked gigs the owner applied to."),
        matchesPerGig: z.number().int().min(1).max(50).optional().describe("Best people per gig. Default 5."),
      },
      annotations: READ_ONLY,
    },
    ({ includeApplied, matchesPerGig }) => runTool(() => listReferOut({ includeApplied, matchesPerGig })),
  );

  server.registerTool(
    "suggest_refer_out",
    {
      title: "Suggest gigs to refer out",
      description:
        "Gigs the owner passed on (status ignored) that are still listed, not marked, not applied to, and whose employer does not refuse referrals.",
      inputSchema: { limit: z.number().int().min(1).max(200).optional() },
      annotations: READ_ONLY,
    },
    ({ limit }) => runTool(() => ({ gigs: suggestReferOut({ limit }) })),
  );

  server.registerTool(
    "get_shared_refer_out_list",
    {
      title: "The refer-out list as it may be shared",
      description:
        "The refer-out list for showing to someone else: title, company, link, how many people match and the best score. " +
        "Never a gig the owner applied to, never a person's name, no fees or notes.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () => runTool(() => ({ gigs: sharedReferOutList() })),
  );

  server.registerTool(
    "mark_refer_out",
    {
      title: "Mark a gig refer out",
      description:
        "Puts a gig on the refer-out list. reason: 'passed' (the owner passed on it), 'match-gap' (scored well on everything except match) " +
        "or 'manual'. Refused when the employer refuses agency or third-party submissions, and for a gig the owner applied to unless allowApplied.",
      inputSchema: {
        gigKey,
        reason: z.enum(REFER_OUT_REASONS),
        note: z.string().optional(),
        allowApplied: z.boolean().optional().describe("Refer out a gig the owner applied to anyway."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ gigKey, reason, note, allowApplied }) => runTool(() => markGigReferOut(gigKey, { reason, note, allowApplied })),
  );

  server.registerTool(
    "unmark_refer_out",
    {
      title: "Take a gig off the refer-out list",
      description: "Takes a gig off the refer-out list. Its note to the employer and any introductions are kept as history.",
      inputSchema: { gigKey },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ gigKey }) => runTool(() => ({ gigKey, removed: unmarkReferOut(gigKey) })),
  );

  server.registerTool(
    "list_referral_people",
    {
      title: "List people who agreed to be matched",
      description: "The people the owner may match to refer-out gigs: skills, work types, rate range, locations and their recorded yes to being matched.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () => runTool(() => ({ people: listReferralPeople() })),
  );

  server.registerTool(
    "save_referral_person",
    {
      title: "Save a person who agreed to be matched",
      description:
        "Saves a person for refer out: name, skills, workTypes (fractional, interim, contract, full-time), optional rate range, locations, " +
        "remoteOnly and resume text, and consent {at, how}: when and how they said yes to being matched. Refused without that yes. " +
        "Passing an existing id replaces that person.",
      inputSchema: { id: z.number().int().positive().optional().describe("Existing person to replace."), person: ReferralPersonSchema },
      // Replaces the stored person when given its id.
      annotations: { ...WRITE, destructiveHint: true },
    },
    ({ id, person }) => runTool(() => saveReferralPerson({ ...person, id })),
  );

  server.registerTool(
    "remove_referral_person",
    {
      title: "Remove a person",
      description: "Removes a person and every introduction kept about them. It cannot be undone.",
      inputSchema: { id: personId },
      annotations: { ...WRITE_IDEMPOTENT, destructiveHint: true },
    },
    ({ id }) => runTool(() => ({ id, removed: removeReferralPerson(id) })),
  );

  server.registerTool(
    "set_employer_referral_policy",
    {
      title: "Record whether an employer takes referrals",
      description:
        "Records an employer's stance on third-party introductions: 'accepts' (with terms), 'refuses' (its gigs are skipped) or 'unknown'. " +
        "An owner's 'accepts' overrides a posting that reads as refusing agencies. Omitted terms or evidence keep what is stored.",
      inputSchema: {
        company: z.string().trim().min(1),
        stance: z.enum(EMPLOYER_STANCES),
        terms: z.string().optional(),
        evidence: z.string().optional().describe("Where this came from."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ company, stance, terms, evidence }) => runTool(() => setEmployerReferralPolicy(company, { stance, terms, evidence })),
  );

  server.registerTool(
    "draft_referral_inquiry",
    {
      title: "Draft a note asking an employer about introductions",
      description:
        "Drafts the note asking the employer whether they accept introductions and on what terms. It names nobody. Pass text to save " +
        "the owner's own wording. GigRadar never sends it; the owner approves it (approve_referral_inquiry) and sends it themselves.",
      inputSchema: { gigKey, text: z.string().optional(), signature: z.string().optional() },
      annotations: WRITE,
    },
    ({ gigKey, text, signature }) => runTool(() => draftReferralInquiry(gigKey, { text, signature })),
  );

  server.registerTool(
    "approve_referral_inquiry",
    {
      title: "Approve the note to an employer",
      description: "Marks the drafted note as approved by the owner. Call only after the owner has read and approved this exact text; this tool cannot check that, so never approve on your own. Editing it later makes it a draft again.",
      inputSchema: { gigKey },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ gigKey }) => runTool(() => approveInquiry(gigKey)),
  );

  server.registerTool(
    "record_referral_inquiry_sent",
    {
      title: "Record that the owner sent the note",
      description: "Records that the owner sent the approved note. Refused for a note that is not approved.",
      inputSchema: { gigKey, sentAt: when.optional() },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ gigKey, sentAt }) => runTool(() => recordInquirySent(gigKey, { sentAt })),
  );

  server.registerTool(
    "record_referral_reply",
    {
      title: "Record the employer's reply about introductions",
      description:
        "Records the employer's answer: 'accepts' (with terms; agreed=true once the owner and employer agreed them) or 'refuses', " +
        "which also marks the employer so its other gigs are skipped.",
      inputSchema: {
        gigKey,
        answer: z.enum(["accepts", "refuses"]),
        terms: z.string().optional(),
        agreed: z.boolean().optional().describe("The terms are agreed; a person's details may follow once they say yes to the role."),
      },
      annotations: WRITE,
    },
    ({ gigKey, answer, terms, agreed }) => runTool(() => recordReferralReply(gigKey, { answer, terms, agreed })),
  );

  server.registerTool(
    "record_referral_role_consent",
    {
      title: "Record a person's yes to a specific role",
      description:
        "Records that a person said yes to being put forward for this specific role (said='yes', with at and how), or that they " +
        "withdrew it (said='withdrawn').",
      inputSchema: {
        gigKey,
        personId,
        said: z.enum(["yes", "withdrawn"]),
        at: when.optional().describe("When they said yes. Default now."),
        how: z.string().optional().describe("How they said yes, e.g. 'replied yes by text'. Required for 'yes'."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ gigKey, personId, said, at, how }) =>
      runTool(() => {
        if (said === "withdrawn") return withdrawRoleConsent(gigKey, personId);
        if (!how?.trim()) throw new Error("record_referral_role_consent: say how the person said yes");
        // Without `at`, a repeat call keeps the date already recorded.
        return recordRoleConsent(gigKey, personId, { at: at ?? getIntro(gigKey, personId)?.roleConsentAt ?? new Date().toISOString(), how });
      }),
  );

  server.registerTool(
    "get_introduction_packet",
    {
      title: "A person's details for the employer",
      description:
        "Returns the person's name, skills, work types and resume text to put forward for one role. Refused until the person said yes " +
        "to that role and the employer agreed to terms.",
      inputSchema: { gigKey, personId },
      annotations: READ_ONLY,
    },
    ({ gigKey, personId }) => runTool(() => introductionPacket(gigKey, personId)),
  );

  server.registerTool(
    "record_referral_introduction",
    {
      title: "Record an introduction",
      description: "Records the date the owner introduced the person to the employer. Refused on the same conditions as get_introduction_packet.",
      inputSchema: { gigKey, personId, introducedAt: when.optional().describe("Default now.") },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ gigKey, personId, introducedAt }) =>
      runTool(() =>
        // Without `introducedAt`, a repeat call keeps the date already recorded.
        recordIntroduction(gigKey, personId, introducedAt ?? getIntro(gigKey, personId)?.introducedAt ?? new Date().toISOString()),
      ),
  );

  server.registerTool(
    "update_referral_outcome",
    {
      title: "Update an introduction's outcome and fee",
      description: "Updates an introduction that was made: outcome (pending, interviewing, hired, declined, no-response), fee amount and currency, fee status (none, agreed, invoiced, paid) and a note.",
      inputSchema: {
        gigKey,
        personId,
        outcome: z.enum(INTRO_OUTCOMES).optional(),
        feeAmount: z.number().min(0).nullable().optional(),
        feeCurrency: z.string().trim().min(1).nullable().optional(),
        feeStatus: z.enum(FEE_STATUSES).optional(),
        note: z.string().nullable().optional(),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ gigKey, personId, ...update }) => runTool(() => updateIntroOutcome(gigKey, personId, update)),
  );
}
