import { sameCompanyRole, type CompanyRole } from "../apply/dedupe.js";
import { classifyInboxMessage, currentMessageText, type InboxMessage } from "./classify.js";

export type MailOutcome = "confirmation" | "rejection" | "interview";
export type MailOutcomeClassification = MailOutcome | "other";

export function classifyMailOutcome(message: InboxMessage): MailOutcomeClassification {
  const classification = classifyInboxMessage(message).kind;
  const text = currentMessageText(message);
  if (classification === "decline" || /\b(?:you were|you have) not (?:been )?selected\b|\bposition has been filled\b/i.test(text)) {
    return "rejection";
  }
  if (/\b(?:schedule|book|arrange|set up|invite you (?:to|for)|your availability for)\b.{0,70}\binterview\b|\binterview invitation\b|\b(?:invite|invitation) to interview\b|\binterview request\b/i.test(text)) {
    return "interview";
  }
  return classification === "confirmation" ? "confirmation" : "other";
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
function namedRoles(message: InboxMessage): CompanyRole[] {
  const lines = [message.subject, ...message.body.split(/\r?\n/)];
  const roles: CompanyRole[] = [];
  for (const line of lines) {
    if (/^\s*(?:>|On .+ wrote:|[- ]*(?:Original Message|Forwarded message))/i.test(line)) break;
    const match = line.trim().match(/^(?:(?:re|fw|fwd):\s*)*(?:(?:(?:we (?:have )?received |we appreciate )?(?:your )?application (?:for|to))\s+|(?:thank you|thanks) for applying (?:for|to)\s+|your\s+)?(.+?)(?: application)?\s+(?:at|@)\s+(.+?)[.!]?$/i);
    if (match) {
      const role = { role: match[1], company: match[2] };
      if (line === message.subject) return [role];
      roles.push(role);
    }
  }
  return roles;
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
