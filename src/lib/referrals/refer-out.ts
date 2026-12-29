// Refer out (#659): the list of good gigs the owner is not applying to,
// matched to people who agreed to be matched. Reads gigs and applications
// through their store functions and the refer-out rows through
// store/referrals.ts; the rules are in score.ts and policy.ts.
import { gigsWithRecordedApplication } from "../store/applications.js";
import { getDb, withTransaction } from "../store/db.js";
import { getGig, listGigs, type DbOption } from "../store/gigs.js";
import {
  approveInquiry,
  getEmployerReferralPolicy,
  getInquiry,
  getIntro,
  getReferOutMark,
  getReferralPerson,
  listIntros,
  listReferOutMarks,
  listReferralPeople,
  markReferOut,
  recordEmployerReply,
  saveInquiryDraft,
  setEmployerReferralPolicy,
  stampIntroduced,
  type EmployerStance,
  type ReferOutMark,
  type ReferOutReason,
  type ReferralInquiry,
  type ReferralIntro,
} from "../store/referrals.js";
import type { StoredGig } from "../store/types.js";
import type { ScoreWeights } from "../matching/five-part.js";
import { draftEmployerInquiry, postingRefusesAgencies, shareBlockers } from "./policy.js";
import { scorePersonForGig } from "./score.js";

type Options = DbOption & { now?: string };

/** Why the employer will not take a referral for this gig, or null when nothing says so. */
export function employerRefusal(gig: Pick<StoredGig, "key" | "company" | "description">, opts: DbOption = {}): string | null {
  const policy = getEmployerReferralPolicy(gig.company, opts);
  if (policy?.stance === "refuses") return `employer refuses third-party submissions${policy.evidence ? ` (${policy.evidence})` : ""}`;
  // Holds for a gig with no company name too, where no employer row can be kept.
  if (getInquiry(gig.key, opts)?.reply === "refuses") return "employer declined introductions for this gig";
  if (policy?.stance === "accepts") return null;
  const sentence = postingRefusesAgencies(gig.description);
  return sentence ? `posting refuses agency submissions: "${sentence}"` : null;
}

function ownerApplied(gig: StoredGig, recorded: Set<string>): boolean {
  if (gig.status === "applied" || gig.status === "interview" || recorded.has(gig.key)) return true;
  // An applied gig that was delisted or closed is archived with an outcome
  // ("withdrawn", "rejected", an inbox closure); only "expired_unapplied" says it was never applied to.
  return gig.outcomeReason !== null && gig.outcomeReason !== "expired_unapplied";
}

function requireGig(gigKey: string, opts: DbOption): StoredGig {
  const gig = getGig(gigKey, { ...opts, readOnly: true });
  if (!gig) throw new Error(`no gig ${gigKey}`);
  return gig;
}

/**
 * Marks a gig "refer out". Refused when the employer refuses third-party
 * submissions, and, unless `allowApplied`, when the owner applied to it.
 */
export function markGigReferOut(
  gigKey: string,
  input: { reason: ReferOutReason; note?: string; allowApplied?: boolean },
  opts: Options = {},
): ReferOutMark {
  const gig = requireGig(gigKey, opts);
  const refusal = employerRefusal(gig, opts);
  if (refusal) throw new Error(`markGigReferOut: ${refusal}`);
  if (!input.allowApplied && ownerApplied(gig, gigsWithRecordedApplication([gigKey], opts))) {
    throw new Error("markGigReferOut: you applied to this gig; pass allowApplied to refer it out anyway");
  }
  return markReferOut(gigKey, input.reason, input.note, opts);
}

export interface ReferOutMatch {
  personId: number;
  name: string;
  total: number;
  unknown: string[];
  capped: boolean;
  reasons: string[];
  roleConsentAt: string | null;
  introducedAt: string | null;
  outcome: ReferralIntro["outcome"] | null;
  /** What still stands in the way of sharing this person's name or resume for this role. Empty: may be shared. */
  shareBlockers: string[];
}

export interface ReferOutEntry {
  gigKey: string;
  title: string;
  company: string | null;
  url: string;
  reason: ReferOutReason;
  note: string | null;
  markedAt: string;
  appliedByOwner: boolean;
  employer: { stance: EmployerStance; terms: string | null };
  inquiry: Pick<ReferralInquiry, "status" | "reply" | "terms" | "termsAgreedAt"> | null;
  matches: ReferOutMatch[];
  excluded: { personId: number; name: string; reason: string }[];
}

export interface ReferOutList {
  gigs: ReferOutEntry[];
  /** Marked gigs left out: employer refuses, or no longer stored. */
  skipped: { gigKey: string; title: string | null; company: string | null; reason: string }[];
  /** Marked gigs the owner applied to, left out (shown only with includeApplied). */
  hiddenApplied: number;
}

export interface ReferOutListOptions extends DbOption {
  /** Show gigs the owner applied to as well. Off by default; the shared list never shows them. */
  includeApplied?: boolean;
  /** Best people shown per gig. Default 5. */
  matchesPerGig?: number;
  weights?: ScoreWeights;
}

export function listReferOut(opts: ReferOutListOptions = {}): ReferOutList {
  const marks = listReferOutMarks(opts);
  const people = listReferralPeople(opts);
  const recorded = gigsWithRecordedApplication(marks.map((m) => m.gigKey), opts);
  const out: ReferOutList = { gigs: [], skipped: [], hiddenApplied: 0 };
  for (const mark of marks) {
    const gig = getGig(mark.gigKey, { ...opts, readOnly: true });
    if (!gig) {
      out.skipped.push({ gigKey: mark.gigKey, title: null, company: null, reason: "gig is no longer stored" });
      continue;
    }
    const refusal = employerRefusal(gig, opts);
    if (refusal) {
      out.skipped.push({ gigKey: gig.key, title: gig.title, company: gig.company ?? null, reason: refusal });
      continue;
    }
    const applied = ownerApplied(gig, recorded);
    if (applied && !opts.includeApplied) {
      out.hiddenApplied++;
      continue;
    }
    const policy = getEmployerReferralPolicy(gig.company, opts);
    const inquiry = getInquiry(gig.key, opts);
    const intros = new Map(listIntros({ gigKey: gig.key }, opts).map((i) => [i.personId, i]));
    const matches: ReferOutMatch[] = [];
    const excluded: ReferOutEntry["excluded"] = [];
    for (const person of people) {
      const fit = scorePersonForGig(gig, person, { weights: opts.weights });
      if (fit.excluded) {
        excluded.push({ personId: person.id, name: person.name, reason: fit.reason });
        continue;
      }
      const intro = intros.get(person.id);
      matches.push({
        personId: person.id,
        name: person.name,
        total: fit.score.total,
        unknown: fit.score.unknown,
        capped: fit.score.capped,
        reasons: fit.reasons,
        roleConsentAt: intro?.roleConsentAt ?? null,
        introducedAt: intro?.introducedAt ?? null,
        outcome: intro?.introducedAt ? intro.outcome : null,
        shareBlockers: shareBlockers({
          roleConsentAt: intro?.roleConsentAt ?? null,
          termsAgreedAt: inquiry?.termsAgreedAt ?? null,
          employerRefuses: false,
        }),
      });
    }
    matches.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    out.gigs.push({
      gigKey: gig.key,
      title: gig.title,
      company: gig.company ?? null,
      url: gig.url,
      reason: mark.reason,
      note: mark.note,
      markedAt: mark.markedAt,
      appliedByOwner: applied,
      employer: { stance: policy?.stance ?? "unknown", terms: policy?.terms ?? null },
      inquiry: inquiry ? { status: inquiry.status, reply: inquiry.reply, terms: inquiry.terms, termsAgreedAt: inquiry.termsAgreedAt } : null,
      matches: matches.slice(0, opts.matchesPerGig ?? 5),
      excluded,
    });
  }
  return out;
}

/**
 * Gigs the owner passed on (status `ignored`), still listed, not marked yet,
 * not applied to, and from an employer that does not refuse referrals.
 */
export function suggestReferOut(opts: DbOption & { limit?: number } = {}): { gigKey: string; title: string; company: string | null; url: string }[] {
  const passed = listGigs({ status: "ignored" }, opts).filter((g) => !g.unavailableSince && !getReferOutMark(g.key, opts));
  const recorded = gigsWithRecordedApplication(passed.map((g) => g.key), opts);
  return passed
    .filter((g) => !recorded.has(g.key) && !employerRefusal(g, opts))
    .slice(0, opts.limit ?? 50)
    .map((g) => ({ gigKey: g.key, title: g.title, company: g.company ?? null, url: g.url }));
}

/**
 * The refer-out list as it may be shown to someone else: no gig the owner
 * applied to (whatever the options), no names, no fees, no notes.
 */
export function sharedReferOutList(opts: DbOption & { weights?: ScoreWeights } = {}) {
  return listReferOut({ ...opts, includeApplied: false, matchesPerGig: Number.MAX_SAFE_INTEGER }).gigs
    .filter((g) => !g.appliedByOwner)
    .map((g) => ({
      title: g.title,
      company: g.company,
      url: g.url,
      matchingPeople: g.matches.length,
      bestScore: g.matches[0]?.total ?? null,
    }));
}

/** Drafts (or redrafts) the note asking the employer whether they accept introductions. Nothing is sent. */
export function draftReferralInquiry(gigKey: string, input: { text?: string; signature?: string } = {}, opts: Options = {}): ReferralInquiry {
  const gig = requireGig(gigKey, opts);
  const refusal = employerRefusal(gig, opts);
  if (refusal) throw new Error(`draftReferralInquiry: ${refusal}`);
  return saveInquiryDraft(gigKey, input.text?.trim() || draftEmployerInquiry(gig, input.signature), opts);
}

export { approveInquiry };

/** Records the employer's reply; a refusal also marks the employer, so its other gigs are skipped. */
export function recordReferralReply(
  gigKey: string,
  reply: { answer: "accepts" | "refuses"; terms?: string; agreed?: boolean },
  opts: Options = {},
): ReferralInquiry {
  const gig = requireGig(gigKey, opts);
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const inquiry = recordEmployerReply(gigKey, reply, { ...opts, db });
    if (reply.answer === "refuses" && gig.company) {
      setEmployerReferralPolicy(gig.company, { stance: "refuses", evidence: `declined introductions for ${gig.title}` }, { ...opts, db });
    }
    return inquiry;
  });
}

function blockersFor(gigKey: string, personId: number, opts: DbOption): string[] {
  const gig = requireGig(gigKey, opts);
  if (!getReferralPerson(personId, opts)) throw new Error(`no person ${personId}`);
  const intro = getIntro(gigKey, personId, opts);
  return shareBlockers({
    roleConsentAt: intro?.roleConsentAt ?? null,
    termsAgreedAt: getInquiry(gigKey, opts)?.termsAgreedAt ?? null,
    employerRefuses: employerRefusal(gig, opts) !== null,
  });
}

/**
 * The person's name, skills and resume text for the employer. Refused until
 * the person said yes to this role and the employer agreed to terms.
 */
export function introductionPacket(gigKey: string, personId: number, opts: DbOption = {}) {
  const blockers = blockersFor(gigKey, personId, opts);
  if (blockers.length) throw new Error(`introductionPacket: not yet: ${blockers.join("; ")}`);
  const person = getReferralPerson(personId, opts)!;
  return { name: person.name, skills: person.skills, workTypes: person.workTypes, resumeText: person.resumeText ?? null };
}

/** Records the introduction date. Refused on the same conditions as introductionPacket(). */
export function recordIntroduction(gigKey: string, personId: number, introducedAt: string, opts: Options = {}): ReferralIntro {
  const blockers = blockersFor(gigKey, personId, opts);
  if (blockers.length) throw new Error(`recordIntroduction: not yet: ${blockers.join("; ")}`);
  return stampIntroduced(gigKey, personId, introducedAt, opts);
}
