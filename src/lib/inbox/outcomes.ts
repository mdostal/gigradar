import { canonicalCompanyKey, sameCompanyRole, type CompanyRole } from "../apply/dedupe.js";
import { jobIdentities } from "../apply/job-url.js";
import { classifyInboxMessage, currentMessageBody, currentMessageText, isInboxConfirmation, type InboxMessage } from "./classify.js";

export type MailOutcome = "closed" | "confirmation" | "rejection" | "interview" | "assessment" | "offer";
export type MailOutcomeClassification = MailOutcome | "other";

export function classifyMailOutcome(message: InboxMessage): MailOutcomeClassification {
  const classification = classifyInboxMessage(message).kind;
  if (classification === "closed") return "closed";
  const text = currentMessageText(message);
  if (classification === "decline" || /\b(?:you were|you have) not (?:been )?selected\b/i.test(text)) {
    return "rejection";
  }
  if (/\b(?:pleased|delighted|excited) to offer you (?:the |a |our )?(?:position|role|job)\b|\b(?:attached|enclosed) (?:is|find) your (?:formal |written )?offer (?:letter|of employment)\b/i.test(text)) {
    return "offer";
  }
  const interviewInvitation = /\b(?:interview invitation|interview request|(?:invite you|invitation) to interview)\b/i;
  const interviewAction = /\b(?:please|can you|could you|would you|we(?:'d| would) like to)\s+(?:schedule|book|arrange|set up|confirm|select|choose)\b[^.!?]{0,60}\binterview\b|\byour availability for (?:an? )?interview\b/i;
  const receipt = isInboxConfirmation(text);
  // A receipt often says what may come next ("if your profile is a match,
  // we'd like to schedule an interview"); that is not an invitation.
  const sentences = receipt ? text.split(/(?<=[.!?])\s+/).filter((sentence) => !CONDITIONAL.test(sentence)) : [text];
  if (!isBulkMail(message) && sentences.some((sentence) => interviewInvitation.test(sentence) || interviewAction.test(sentence))) {
    return "interview";
  }
  return receipt ? "confirmation" : "other";
}

const CONDITIONAL = /\b(?:if|whether|in the event|should (?:you|your|we)|we (?:may|might)|may (?:contact|reach out|invite|be in touch)|once we(?:'ve| have)? review|candidates who|shortlisted candidates|selected candidates)\b/i;

/** Services that send newsletters and marketing mail for others. */
const NEWSLETTER_DOMAINS = [
  "substack.com", "beehiiv.com", "convertkit.com", "convertkit-mail.com", "convertkit-mail2.com", "ck.page",
  "mcsv.net", "mcdlv.net", "rsgsv.net", "list-manage.com", "mailchimpapp.net", "ghost.io", "buttondown.email",
  "mlsend.com", "mailerlite.com", "createsend.com", "cmail19.com", "cmail20.com", "ccsend.com", "hubspotemail.net",
  "sendibt3.com", "sendinblue.com", "brevo.com", "medium.com", "e.linkedin.com",
];
const NEWSLETTER_SENDER = /^(?:newsletters?|digest|news|marketing|weekly|community|events?)(?:[-+._][\w.+-]*)?@/i;

function onDomain(domain: string, entries: readonly string[]): boolean {
  return entries.some((entry) => domain === entry || domain.endsWith(`.${entry}`));
}

/**
 * Mail sent to a list: it carries a non-ATS `List-Unsubscribe` header, comes from a
 * newsletter service, or from a newsletter address. Such mail is never an
 * interview or an assessment for the owner, whatever words it uses.
 */
export function isBulkMail(message: InboxMessage): boolean {
  const address = message.sender.trim().match(/<([^<>]+)>$/)?.[1] ?? message.sender.trim();
  const domain = senderDomain(message.sender);
  if (message.mailingList && !(domain && onDomain(domain, ATS_MAIL_DOMAINS))) return true;
  return NEWSLETTER_SENDER.test(address) || (domain !== undefined && onDomain(domain, NEWSLETTER_DOMAINS));
}

/** A list broadcast must not create a task, deadline or stage change. */
export function isNoReplyBroadcast(message: InboxMessage): boolean {
  if (!message.mailingList || !isBulkMail(message)) return false;
  const address = message.sender.trim().match(/<([^<>]+)>$/)?.[1] ?? message.sender.trim();
  return /^(?:do[-_.]?)?no(?:t)?[-_.]?reply(?:[+._-][^@]*)?@/i.test(address);
}

export function senderDomain(sender: string): string | undefined {
  const address = sender.trim().match(/<([^<>]+)>$/)?.[1] ?? sender.trim();
  return /^[^@\s<>]+@([a-z\d-]+(?:\.[a-z\d-]+)+)$/i.exec(address)?.[1]?.toLowerCase();
}

function listingDomain(url: string): string | undefined {
  try {
    const listing = new URL(url);
    if (listing.protocol === "https:" || listing.protocol === "http:") {
      return listing.hostname.replace(/^www\./, "");
    }
  } catch {
    return undefined;
  }
}

// Extract a complete company and role from an explicit identity line. Free-text
// substring matches can confuse Engineer with Senior Engineer or C++ with C#.
export function namedRoles(message: InboxMessage): CompanyRole[] {
  const update = message.subject.trim().match(/^Update on your application:\s*(.+)$/i);
  if (update) {
    const body = currentMessageBody(message).replace(/\s+/g, " ");
    const matches = body.matchAll(/\bthe ((?:(?!\bthe )[^,!?]){1,120}?) role you applied for has been removed\b/gi);
    return Array.from(matches, (match) => ({ company: update[1]!, role: match[1]! }));
  }
  const subject = namedRole(message.subject);
  if (subject) return [subject];

  const roles: CompanyRole[] = [];
  for (const line of message.body.split(/\r?\n/)) {
    if (/^\s*(?:>|On .+ wrote:|[- ]*(?:Original Message|Forwarded message))/i.test(line)) break;
    const role = namedRole(line);
    if (role) roles.push(role);
  }
  return roles;
}

function namedRole(line: string): CompanyRole | undefined {
  const identity = line.trim()
    .replace(/^(?:(?:re|fw|fwd):\s*)+/i, "")
    .replace(/^(?:update on|intro request update\s*-)\s+/i, "")
    .replace(/^(?:interview (?:invitation|request)|application (?:update|confirmation)):\s*/i, "")
    .replace(/^(?:(?:we (?:have )?received )?(?:your )?application (?:for|to)|(?:thank you|thanks) for applying (?:for|to)|your)\s+/i, "");
  const match = identity.match(/^(.+?)(?: application)?\s+(?:at|@)\s+(.+?)[.!]?$/i);
  if (match) return { role: match[1], company: match[2] };
}

/** Applicant tracking systems that mail candidates on an employer's behalf. */
const ATS_MAIL_DOMAINS = [
  "greenhouse.io", "greenhouse-mail.io", "lever.co", "ashbyhq.com", "myworkday.com", "workday.com",
  "smartrecruiters.com", "icims.com", "jobvite.com", "bamboohr.com", "workable.com", "workablemail.com",
  "teamtailor.com", "teamtailor-mail.com", "recruitee.com", "breezy.hr", "applytojob.com", "rippling.com",
  "personio.de", "personio.com", "pinpointhq.com", "dover.com", "wellfound.com",
];

type MatchableGig = { company?: string | null; title: string; url: string; applyUrl?: string | null };

/** How a mail outcome was linked to its gig. */
export type MailOutcomeMatch = "application-url" | "company-role";

/** The http(s) links in the message's own text (not the quoted part). */
function linksIn(message: InboxMessage): string[] {
  return Array.from(currentMessageBody(message).matchAll(/https?:\/\/[^\s<>"')\]]+/g), ([raw]) => raw.replace(/[.,;:!?]+$/, ""));
}

/**
 * Whether the sender may speak for this gig's employer: it mails from the
 * listing's or the application's host, from the company's own domain, or
 * from an ATS that mails for employers. A stranger's domain naming the role
 * is not enough.
 */
function trustedSender(domain: string, gig: MatchableGig): boolean {
  for (const url of [gig.url, gig.applyUrl]) {
    const host = url ? listingDomain(url) : undefined;
    if (host && (domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`))) return true;
  }
  const company = canonicalCompanyKey(gig.company).replace(/[^\p{L}\p{N}]+/gu, "");
  if (company.length >= 3 && domain.split(".").some((label) => label.replace(/-/g, "") === company || label.split("-").includes(company))) {
    return true;
  }
  return onDomain(domain, ATS_MAIL_DOMAINS);
}

/**
 * Which gig a mail outcome is about, and how that was decided: first by a
 * link in the message to the gig's listing or application URL, then by the
 * company and role the message names, from a sender that may speak for that
 * employer. Undefined when nothing matches, or more than one gig does.
 */
export function matchMailOutcomeWithReason<T extends MatchableGig>(
  message: InboxMessage,
  gigs: readonly T[],
): { gig: T; match: MailOutcomeMatch } | undefined {
  const linked = jobIdentities(...linksIn(message));
  if (linked.size > 0) {
    const byUrl = gigs.filter((gig) => [...jobIdentities(gig.url, gig.applyUrl)].some((identity) => linked.has(identity)));
    if (byUrl.length === 1) return { gig: byUrl[0]!, match: "application-url" };
    if (byUrl.length > 1) return undefined;
  }

  const domain = senderDomain(message.sender);
  if (!domain) return undefined;
  const roles = namedRoles(message);
  if (roles.length === 0) return undefined;
  const matches = gigs.filter((gig) => trustedSender(domain, gig) &&
    roles.every((role) => sameCompanyRole(role, { company: gig.company, role: gig.title })));
  return matches.length === 1 ? { gig: matches[0]!, match: "company-role" } : undefined;
}

export function matchMailOutcome<T extends MatchableGig>(message: InboxMessage, gigs: readonly T[]): T | undefined {
  return matchMailOutcomeWithReason(message, gigs)?.gig;
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}+#]+/gu) ?? [];

/** Weaker evidence is useful only for existing applications, never to invent one. */
export function appliedMailCandidates<T extends MatchableGig & { key: string }>(
  message: InboxMessage, applied: readonly T[],
): T[] {
  const domain = senderDomain(message.sender);
  if (!domain || isBulkMail(message)) return [];
  const text = currentMessageText(message);
  if (onDomain(domain, ["gofractional.com"])) {
    const ids = Array.from(text.matchAll(/#([a-z0-9]+)\b/gi), m => m[1]!.toLowerCase());
    if (ids.length) return applied.filter(gig => gig.key.startsWith("gofractional:") &&
      ids.some(id => gig.key.toLowerCase().endsWith(`-${id}`)));
  }

  const shared = onDomain(domain, [...ATS_MAIL_DOMAINS, "linkedin.com", "gofractional.com"]);
  const tokens = words(text);
  const displayName = message.sender.match(/^([^<>]+)</)?.[1] ?? "";
  const phrase = ` ${words(displayName).join(" ")} ${tokens.join(" ")} `;
  const employer = domain.split(".").at(-2)?.replaceAll("-", "");
  const candidates = applied.filter(gig => {
    const name = words(canonicalCompanyKey(gig.company)).join(" ");
    if (shared) return name.length >= 3 && phrase.includes(` ${name} `);
    const label = name.replaceAll(" ", "");
    return (label.length >= 3 && employer === label) ||
      [gig.url, gig.applyUrl].some(url => {
        const host = url && listingDomain(url);
        return host && (domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`));
      });
  });
  // Respect explicit role names even if they contradict the only open application.
  const roles = namedRoles(message);
  if (roles.length) return candidates.filter(gig =>
    roles.every(role => sameCompanyRole(role, { company: gig.company, role: gig.title })));

  const terms = new Set(tokens);
  // Shared terms ("Engineer") cannot outweigh a distinguishing word
  // ("Platform"). Conflicting terms leave all plausible roles for review.
  const hits = candidates.map(gig => words(gig.title).filter(word =>
    word.length >= 2 && !/^(?:the|of|and|in|for|to|at|remote|role|job)$/.test(word) && terms.has(word)));
  const mentioned = [...new Set(hits.flat())];
  const byTitle = candidates.filter((_, index) => mentioned.every(word => hits[index]!.includes(word)));
  return byTitle.length ? byTitle : candidates.filter((_, index) => hits[index]!.length);
}
