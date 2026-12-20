import { canonicalCompanyKey } from "../apply/dedupe.js";
import { senderDomain } from "../inbox/outcomes.js";

/** An open application an unlinked assessment invite may belong to. */
export interface AssessmentMatchCandidate {
  gigKey: string;
  title: string;
  company: string | null;
  url: string;
  applyUrl: string | null;
}

/** What an invite read from mail says about itself (PANT-3179). */
export interface AssessmentClue {
  sender: string | null;
  subject: string | null;
  title: string | null;
  company: string | null;
}

export type AssessmentMatchSignal = "domain" | "company" | "role";

const WEIGHT: Record<AssessmentMatchSignal, number> = { domain: 2, company: 2, role: 1 };

const words = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

function host(url: string | null): string | undefined {
  try {
    return url ? new URL(url).hostname.toLowerCase().replace(/^www\./, "") : undefined;
  } catch {
    return undefined;
  }
}

function signals(clue: AssessmentClue, domain: string | undefined, candidate: AssessmentMatchCandidate): AssessmentMatchSignal[] {
  // The sender's display name may name the company; its address is the domain signal's.
  const name = clue.sender?.match(/^(.*?)<[^<>]*>$/)?.[1];
  const text = words([clue.subject, clue.title, clue.company, name].filter(Boolean).join(" "));
  const company = canonicalCompanyKey(candidate.company);
  const compact = company.replace(/[^\p{L}\p{N}]+/gu, "");
  const found: AssessmentMatchSignal[] = [];
  // The sender mails from the employer's own domain, or from the host its application went to.
  // A listing's board host says nothing: every gig on that board shares it.
  const applyHost = host(candidate.applyUrl);
  if (domain && ((compact.length >= 3 && domain.split(".").some((label) => label.replace(/-/g, "") === compact || label.split("-").includes(compact)))
    || (applyHost && (domain === applyHost || domain.endsWith(`.${applyHost}`))))) found.push("domain");
  if (compact.length >= 3 && text.includes(words(company))) found.push("company");
  const role = words(candidate.title);
  if (role.trim().length >= 4 && text.includes(role)) found.push("role");
  return found;
}

/**
 * Links an assessment invite read from mail to the one open application it
 * names, by the sender's domain, the company and the role in its subject. A
 * role alone is not enough, and a tie between applications links none.
 */
export function matchAssessmentRequest(clue: AssessmentClue, candidates: Iterable<AssessmentMatchCandidate>):
  { gigKey: string; by: AssessmentMatchSignal[] } | null {
  const domain = clue.sender ? senderDomain(clue.sender) : undefined;
  let best: { gigKey: string; by: AssessmentMatchSignal[]; score: number } | null = null;
  let tied = false;
  for (const candidate of candidates) {
    const by = signals(clue, domain, candidate);
    const score = by.reduce((sum, signal) => sum + WEIGHT[signal], 0);
    if (score < 2 || !(by.includes("domain") || by.includes("company"))) continue;
    if (best && score === best.score) tied = true;
    else if (!best || score > best.score) {
      best = { gigKey: candidate.gigKey, by, score };
      tied = false;
    }
  }
  return best && !tied ? { gigKey: best.gigKey, by: best.by } : null;
}
