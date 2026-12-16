import { sameCompanyRole, type CompanyRole } from "../apply/dedupe.js";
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
  if (interviewInvitation.test(text) || interviewAction.test(text)) {
    return "interview";
  }
  return isInboxConfirmation(text) ? "confirmation" : "other";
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

export function matchMailOutcome<T extends { company?: string | null; title: string; url: string }>(
  message: InboxMessage,
  gigs: readonly T[],
): T | undefined {
  const domain = senderDomain(message.sender);
  if (!domain) return undefined;

  const roles = namedRoles(message);
  if (roles.length === 0) return undefined;
  const matches = gigs.filter((gig) => {
    const host = listingDomain(gig.url);
    return host && (domain === host || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`)) &&
      roles.every((role) => sameCompanyRole(role, { company: gig.company, role: gig.title }));
  });
  return matches.length === 1 ? matches[0] : undefined;
}
