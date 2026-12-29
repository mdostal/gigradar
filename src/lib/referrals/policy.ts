// Refer out (#659): what an employer allows, and when a person's details may
// be shared. Pure.

/**
 * Patterns for a posting that refuses agency or third-party submissions.
 * Each is matched within one sentence.
 */
const AGENCY = String.raw`(?:recruit(?:er|ment)s?|recruit(?:ing|ment)\s+(?:firms?|agenc(?:y|ies))|(?:staffing\s+|recruitment\s+)?agenc(?:y|ies)|third[-\s]part(?:y|ies)|staffing\s+(?:firms?|agenc(?:y|ies))|headhunters?)`;
// "No agency experience required" or "no third-party cookies" is about the job, not about submissions.
const NOT_ABOUT_SUBMISSIONS = String.raw`(?!\s+(?:experience|background|knowledge|skills?|required|needed|necessary|cookies|tools?|integrations?|data|software|apps?|vendors?)\b)`;
const NO_AGENCY_PATTERNS: RegExp[] = [
  new RegExp(String.raw`\bno\s+(?:${AGENCY}|c2c|corp[-\s]to[-\s]corp)\b${NOT_ABOUT_SUBMISSIONS}`, "i"),
  new RegExp(String.raw`\b${AGENCY}\b[^.!?\n]{0,60}\b(?:need\s+not\s+apply|will\s+not\s+be\s+(?:accepted|considered)|(?:are\s+)?not\s+accepted|unsolicited)\b`, "i"),
  new RegExp(String.raw`\b${AGENCY}\b[^.!?\n]{0,40}\b(?:please\s+)?(?:do\s+not|don't|never)\s+(?:contact|call|send|submit|reach|email)\b`, "i"),
  new RegExp(String.raw`\b(?:do\s+not|don't|please\s+don't|please\s+do\s+not)\s+(?:contact|submit|send)\b[^.!?\n]{0,40}\b(?:agenc|recruit|third[-\s]part)`, "i"),
  new RegExp(String.raw`\b(?:not\s+accept|won't\s+accept|unsolicited)\b[^.!?\n]{0,60}\b${AGENCY}\b`, "i"),
  new RegExp(String.raw`\b(?:do\s+not|don't|not|never|won't)\s+(?:work|working|partner|partnering)\s+with\s+(?:any\s+|external\s+)?${AGENCY}\b`, "i"),
  /\bprincipals\s+only\b/i,
  /\bdirect\s+applicants\s+only\b/i,
];

/** The sentence where a posting refuses agency or third-party submissions, or null when it does not say so. */
export function postingRefusesAgencies(text: string | undefined): string | null {
  if (!text) return null;
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (NO_AGENCY_PATTERNS.some((p) => p.test(sentence))) return sentence.trim().slice(0, 300);
  }
  return null;
}

export interface ShareState {
  /** When the person said yes to being put forward for this role. */
  roleConsentAt: string | null;
  /** When the employer agreed to terms for this gig. */
  termsAgreedAt: string | null;
  /** The employer refuses third-party submissions. */
  employerRefuses: boolean;
}

/**
 * What still stands in the way of sharing a person's name or resume with the
 * employer for one role. Empty means it may be shared: the person said yes to
 * this specific role and the employer agreed to terms.
 */
export function shareBlockers(state: ShareState): string[] {
  const blockers: string[] = [];
  if (state.employerRefuses) blockers.push("the employer refuses agency or third-party submissions");
  if (!state.roleConsentAt) blockers.push("the person has not said yes to this role");
  if (!state.termsAgreedAt) blockers.push("the employer has not agreed to terms for this role");
  return blockers;
}

export interface InquiryGig {
  title: string;
  company?: string;
  url: string;
}

/**
 * A note asking the employer whether they accept introductions and on what
 * terms. It names nobody. GigRadar never sends it: the owner approves it and
 * sends it themselves.
 */
export function draftEmployerInquiry(gig: InquiryGig, signature?: string): string {
  const who = gig.company ? `${gig.company} hiring team` : "hiring team";
  return [
    `Subject: Introductions for ${gig.title}`,
    "",
    `Hello ${who},`,
    "",
    `I saw your posting for ${gig.title} (${gig.url}). It is not a fit for me, but I know people who may suit it.`,
    "Do you accept introductions from a third party for this role? If you do, on what terms: the fee, when it is due, and how you would like a candidate put forward?",
    "",
    "I will not share anyone's name or details until you have told me your terms and the person has agreed to be put forward for this role.",
    "",
    "Thank you,",
    signature?.trim() || "[your name]",
  ].join("\n");
}
