import { captureIntroMail, linkEvidence } from "../store/intro-evidence.js";
import { listPlatforms } from "../accounts/platforms.js";
import { parseAccounts } from "../accounts/registry.js";
import { readRawConfig } from "../config/save.js";
import { isAutomatedSender, parseSender } from "../people/inbox.js";
import type { DbOption } from "../store/gigs.js";
import { looksLikeCareerFair, networkingDb, recordNetworkingOpportunity, type NetworkingInput } from "../store/networking.js";
import { currentMessageBody, type InboxMessage } from "./classify.js";
import { parseCalendarInvite } from "./interview-invite.js";

export const NETWORKING_MAIL_KEYWORDS = [
  "intro", "introduction", "introduce", "introducing you", "networking event", "community event",
  "roundtable", "event invitation", "event registration", "new community post", "new member",
  "panel invitation", "panel discussion", "call for panelists", "podcast", "invited",
  "career fair", "job fair", "hiring event",
];

const kinds: ReadonlyArray<[NetworkingInput["kind"], RegExp]> = [
  ["podcast-call", /\b(?:podcast (?:guest|invitation|call|recording)|invited? (?:you )?to (?:our|the|a) podcast)\b/i],
  ["panel", /\b(?:panel (?:invitation|discussion|call)|call for panelists)\b/i],
  ["intro", /\b(?:introducing you to|(?:i'd|i would) like to introduce you|networking intro(?:duction)?|community intro(?:duction)?|intro(?:duction)?\s*:)\b|^intro(?:duction)?\s*:/i],
  ["community-post", /\b(?:welcome (?:a |our )?new (?:community )?member|new community post)\b/i],
  ["event", /\b(?:networking event|community event|roundtable|event invitation|event registration|you're invited to (?:an|our) event)\b/i],
];

function hostname(address: string): string | undefined {
  return URL.canParse(address) ? new URL(address).hostname.replace(/^www\./, "").toLowerCase() : undefined;
}

function withinDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function recordNetworkingMail(
  mailbox: string,
  messages: readonly InboxMessage[],
  threadUrl: (threadId: string) => string,
  opts: DbOption & { rawConfig?: Record<string, unknown> } = {},
): void {
  const candidates = messages.flatMap((message) => {
    if (message.sent || /^(?:re|fw|fwd|cancelled|canceled):/i.test(message.subject.trim())) return [];
    const body = currentMessageBody(message);
    // A career fair or hiring event (#461) is read from the subject only, and
    // never from list mail without an invite: marketing mail is not an event.
    const fair = looksLikeCareerFair(message.subject) && (!!message.calendar || !message.mailingList);
    const kind = fair ? "career-fair" as const
      : kinds.find(([, pattern]) => pattern.test(message.subject) || pattern.test(body.slice(0, 500)))?.[0];
    return kind ? [{ message, body, kind }] : [];
  });
  if (candidates.length) {
    const { accounts } = parseAccounts(opts.rawConfig ?? readRawConfig());
    const platforms = [
      ...accounts.flatMap((account) => [account.profileUrl, account.editUrl].flatMap((url) => url ? [{ id: account.platform, url }] : [])),
      ...listPlatforms().map(({ id, home }) => ({ id, url: home })),
    ];
    for (const { message, body, kind } of candidates) {
      const sender = parseSender(message.sender);
      const domain = sender.email?.split("@")[1];
      if (!domain || sender.email === mailbox.toLowerCase() || !Number.isFinite(message.receivedAt)) continue;
      const match = platforms.find(({ url }) => {
        const host = hostname(url);
        return host && withinDomain(domain, host);
      });
      const invite = message.calendar ? parseCalendarInvite(message.calendar, { exclude: [mailbox] }) : undefined;
      if (invite?.cancelled) continue;
      const people = new Map<string, { name: string; handles: { channel: string; handle: string }[] }>();
      const recipients = kind === "intro"
        ? (message.cc?.match(/(?:"[^"]*"|[^,])+|[^,]+/g) ?? []).map(parseSender)
        : [];
      for (const contact of [sender, ...recipients, ...(invite?.people ?? [])]) {
        const email = contact.email?.toLowerCase();
        if (!email || email === mailbox.toLowerCase() || isAutomatedSender(email)) continue;
        if (!people.has(email)) people.set(email, { name: contact.name || email, handles: [{ channel: "email", handle: email }] });
      }
      const webMail = threadUrl(message.threadId);
      // Use a source-domain link or the connected mail client's thread. An arbitrary link in a message is untrusted.
      const url = [invite?.link, ...(message.networkingLinks ?? []), ...(match ? body.match(/https:\/\/[^\s<>"')\]]+/g) ?? [] : [])].find((link) => {
        if (!link || !match || !URL.canParse(link)) return false;
        const parsed = new URL(link);
        return parsed.protocol === "https:" && !parsed.username && !parsed.password && withinDomain(parsed.hostname, hostname(match.url)!);
      }) ?? (webMail.startsWith("https://") ? webMail : undefined);
      const date = invite?.startsAt ?? new Date(message.receivedAt).toISOString();
      recordNetworkingOpportunity({
        sourceRef: JSON.stringify(["mail", mailbox, message.threadId, kind]),
        kind,
        platform: match?.id ?? "email",
        title: message.subject.trim().slice(0, 250) || "Networking invitation",
        date,
        url,
        people: [...people.values()],
        followUpAt: invite?.startsAt && people.size > 0
          ? new Date(Date.parse(invite.startsAt) + 86_400_000).toISOString()
          : kind === "intro" ? undefined : null,
        // Mail without an invite proves only when it came, not when or where the event is (#727).
        ...(kind === "event" || kind === "career-fair" ? { event: {
          dateKnown: !!invite?.startsAt, fromCalendar: !!invite?.startsAt,
          endsAt: invite?.endsAt ?? null, timeZone: invite?.timeZone ?? null, venue: invite?.location ?? null,
        } } : {}),
      }, opts);
    }
  }
  const db = networkingDb(opts);
  for (const message of messages) {
    if (message.mailingList || !Number.isFinite(message.receivedAt)) continue;
    const address = message.sent ? message.to : message.sender;
    if (!address || address.split("@").length !== 2) continue;
    const { email } = parseSender(address);
    if (!email || isAutomatedSender(email) || email === mailbox.toLowerCase()) continue;
    const ref = JSON.stringify([mailbox, message.id]);
    const invite = message.calendar && parseCalendarInvite(message.calendar, { exclude: [mailbox] });
    if (invite) {
      if (!invite.cancelled) captureIntroMail(db, email, ref, message.receivedAt, "booked");
      continue;
    }
    captureIntroMail(db, email, ref, message.receivedAt, message.sent ? "sent" : "received");
    const link = message.sent && (message.sentLink ?? linkEvidence(currentMessageBody(message)));
    if (link) captureIntroMail(db, email, ref, message.receivedAt, link);
  }
}
