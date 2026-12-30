import { linkEvidence } from "../store/intro-evidence.js";
import { currentMessageBody } from "./classify.js";
import {
  extractBodyText, getGmailAccessToken, gmailApiFetch,
  type GmailMessage, type GmailMessagePart, type GmailMessagesListResponse,
} from "../sources/gmail-digest-source.js";
import { linkedInboxMessageIds, recordInboxMessages } from "../store/inbox-followups.js";
import { getDb } from "../store/db.js";
import {
  getMailboxCursor, MAX_WINDOW_DAYS, mailWindowDays, markMessagesSeen, saveMailboxCursor, seenMessageIdsSince,
} from "../store/mailbox-runs.js";
import type { DbOption } from "../store/gigs.js";
import type { SourceConfig } from "../types.js";
import { recordInboxInteractions } from "../people/inbox.js";
import { NETWORKING_MAIL_KEYWORDS } from "./networking.js";
import { ASSESSMENT_MAIL_KEYWORDS } from "../assessments/providers.js";
import type { InboxMessage } from "./classify.js";
import { firstFailure, mapLimited } from "./map-limited.js";

const FOLLOWUP_QUERY = `{application "not selected" "moving forward" "intro request" from:gofractional.com interview maximum limit timeframe cooldown schedule scheduling assessment "coding test" "take-home" "one-way" onboarding availability resume résumé CV project mission opportunity role recruiter "job posting" "please reply" ${[...ASSESSMENT_MAIL_KEYWORDS, ...NETWORKING_MAIL_KEYWORDS].map((word) => `"${word}"`).join(" ")}}`;

/**
 * A message body as the classifiers read it: quoted replies, styles and
 * scripts dropped, tags removed, and the hosts its links point at collected.
 * Shared by the Gmail and IMAP sweeps so both mailboxes classify alike.
 */
export function cleanMailBody(raw: string): { body: string; assessmentDomains: string[]; networkingLinks: string[] } {
  const assessmentDomains: string[] = [];
  const networkingLinks: string[] = [];
  // `[^<>]` ends at the next tag. With `[^>]`, many links that are never closed took minutes (#771).
  const body = raw.slice(0, 50_000)
    .replace(/<(?:blockquote|style|script)\b[^>]*>[\s\S]*?<\/(?:blockquote|style|script)>/gi, " ")
    .replace(/<a\b[^<>]*\bhref=["'](https:\/\/[^"']+)["'][^<>]*>\s*(?:rsvp|register(?: now)?|sign up|view (?:the )?event|reply|view (?:the )?post)\s*<\/a>/gi, (anchor, link: string) => {
      networkingLinks.push(link.replace(/&amp;/gi, "&"));
      return anchor;
    })
    .replace(/<a\b[^<>]*\bhref=["']https?:\/\/([a-z0-9.-]+)(?=[/?:#"'])[^"']*["'][^<>]*>/gi, (anchor, host: string) => {
      assessmentDomains.push(host.toLowerCase());
      return anchor;
    })
    .replace(/<a\b[^<>]*\bhref=["'](https:\/\/[^"']+)["'][^<>]*>\s*(apply(?: here)?|view (?:job|role)|job (?:posting|link))\s*<\/a>/gi, "$2: $1")
    .replace(/<\/?(?:p|div|br|tr)\b[^>]*>/gi, "\n")
    .replace(/<[a-z][^>]*>|<\/[a-z][^>]*>/gi, " ")
    .replace(/&(?:nbsp|#160);/gi, " ")
    .replace(/&(?:amp|#38);/gi, "&")
    .replace(/&(?:apos|#39|#x27|rsquo);/gi, "'");
  return { body, assessmentDomains, networkingLinks };
}

/** A Gmail API message as the classifiers read it; undefined when it has no date or thread. */
export function parseGmailMessage(message: GmailMessage): InboxMessage | undefined {
  const receivedAt = Number(message.internalDate);
  if (!Number.isSafeInteger(receivedAt) || receivedAt <= 0 || !message.threadId) return undefined;
  const header = (name: string) => message.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const { body, assessmentDomains, networkingLinks } = cleanMailBody(extractBodyText(message.payload, true) ?? "");
  if (message.labelIds?.includes("SENT")) {
    const sent = { id: message.id, threadId: message.threadId, receivedAt, sender: "", subject: "", body: "", sent: true };
    return { ...sent, to: header("to"), sentLink: linkEvidence(currentMessageBody({ ...sent, body })) };
  }
  return { id: message.id, threadId: message.threadId, receivedAt, sender: header("from"), subject: header("subject"), cc: header("cc"), body, assessmentDomains, networkingLinks, ...(header("list-unsubscribe") ? { mailingList: true } : {}) };
}

/** The message's calendar part: `text/calendar`, or an attachment that is an .ics file. */
function findCalendarPart(part: GmailMessagePart | undefined): GmailMessagePart | undefined {
  if (!part) return undefined;
  const isCalendar = /^(?:text\/calendar|application\/ics)\b/i.test(part.mimeType ?? "") || /\.ics$/i.test(part.filename ?? "");
  if (isCalendar && (part.body?.data || part.body?.attachmentId)) return part;
  for (const child of part.parts ?? []) {
    const found = findCalendarPart(child);
    if (found) return found;
  }
  return undefined;
}

/**
 * The text of a message's calendar invite, if it has one. An invite Gmail
 * holds as an attachment is fetched with `fetchAttachment`. Invites are
 * small; one over 280,000 base64 characters (about 200 kB) is not read.
 */
export async function readCalendarInvite(
  message: GmailMessage,
  fetchAttachment: (attachmentId: string) => Promise<{ data?: string }>,
): Promise<string | undefined> {
  const part = findCalendarPart(message.payload);
  if (!part) return undefined;
  const data = part.body?.data ?? (await fetchAttachment(part.body!.attachmentId!)).data;
  if (!data || data.length > 280_000) return undefined;
  const text = Buffer.from(data, "base64url").toString("utf8");
  return /BEGIN:VCALENDAR/i.test(text) ? text : undefined;
}

const DAY_MS = 86_400_000;
/** How many message reads one mailbox has in flight at once. */
const FETCH_CONCURRENCY = 4;
/** A message read this recently is not fetched again. */
const SEEN_TTL_MS = DAY_MS;
/** The time one sweep of a mailbox may take. */
const SWEEP_BUDGET_MS = 30_000;

export interface GmailSweepOptions extends DbOption {
  now?: number;
  /** Re-read every message back to the oldest application, and fail if that cannot be finished (#454). */
  fullHistory?: boolean;
}

/** How many days back a mailbox's history goes: to the oldest application, at least 120 days. */
export function gmailHistoryDays(opts: GmailSweepOptions = {}): number {
  const { earliest } = (opts.db ?? getDb()).prepare("SELECT min(submitted_at) AS earliest FROM applications").get() as { earliest: string | null };
  return Math.max(120, earliest ? Math.ceil(((opts.now ?? Date.now()) - Date.parse(earliest)) / DAY_MS) + 1 : 120);
}

/**
 * Reads new application mail from one connected Gmail mailbox; resolves to
 * its address.
 *
 * A sweep first reads the recent window: the days since this mailbox's last
 * complete read, at least 3 and at most 30 (#463). Only that read decides
 * whether the sweep worked. A mailbox whose older mail has not all been
 * read yet (a new connection, or one unread for over 30 days) then spends
 * what is left of its time on the history, skipping messages already read,
 * and picks up where it stopped on the next sweep. Reading the history
 * first, as this once did, meant a mailbox too large to finish in one sweep
 * failed every time and never got to its new mail.
 */
export async function sweepGmailFollowups(
  source: SourceConfig,
  sweptMailboxes: Set<string>,
  opts: GmailSweepOptions = {},
): Promise<string> {
  const accessToken = await getGmailAccessToken(source);
  const signal = AbortSignal.timeout(SWEEP_BUDGET_MS);
  const profile = await gmailApiFetch("/profile", accessToken, signal) as { emailAddress?: string };
  const mailbox = profile.emailAddress?.toLowerCase();
  if (!mailbox) throw new Error("Gmail follow-ups could not identify the connected mailbox.");
  if (sweptMailboxes.has(mailbox)) return mailbox;

  const db = opts.db ?? getDb();
  const now = opts.now ?? Date.now();
  const nowIso = new Date(now).toISOString();

  const readOne = async (id: string): Promise<InboxMessage | undefined> => {
    const raw = await gmailApiFetch(`/messages/${encodeURIComponent(id)}?format=full`, accessToken, signal) as GmailMessage;
    const message = parseGmailMessage(raw);
    if (!message) return undefined;
    const calendar = await readCalendarInvite(raw, (attachmentId) => gmailApiFetch(
      `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`, accessToken, signal,
    ) as Promise<{ data?: string }>);
    return calendar ? { ...message, calendar } : message;
  };

  /** Reads the last `days` days of follow-up mail, except the ids in `skip`. Keeps what it read even when it throws. */
  const readWindow = async (days: number, skip: Set<string>): Promise<void> => {
    const collected: InboxMessage[] = [];
    const read: string[] = [];
    const query = new URLSearchParams({ q: `newer_than:${days}d ${FOLLOWUP_QUERY}`, maxResults: "100" });
    try {
      do {
        const page = await gmailApiFetch(`/messages?${query}`, accessToken, signal) as GmailMessagesListResponse;
        const ids = (page.messages ?? []).map(({ id }) => id).filter((id) => {
          if (skip.has(id)) return false;
          skip.add(id);
          return true;
        });
        const results = await mapLimited(ids, FETCH_CONCURRENCY, readOne);
        results.forEach((result, index) => {
          if (result?.status !== "fulfilled") return;
          read.push(ids[index]!);
          if (result.value) collected.push(result.value);
        });
        const failure = firstFailure(results);
        if (failure) throw failure.reason;
        if (!page.nextPageToken) break;
        query.set("pageToken", page.nextPageToken);
      } while (!signal.aborted);
      signal.throwIfAborted();
    } finally {
      // Preserve completed reads if Gmail times out partway through a page.
      recordInboxMessages(mailbox, collected, opts, source.id);
      markMessagesSeen(mailbox, read, nowIso, { db });
      // People memory (#301): attach each message to its sender and company.
      // A failure here must not lose the sweep that was just recorded.
      try {
        recordInboxInteractions(mailbox, collected, opts);
      } catch (e) {
        console.warn(`gigradar people memory: could not record inbox interactions: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };
  /** Messages with nothing left to learn, plus those read since `sinceIso`. */
  const alreadyRead = (sinceIso: string) =>
    new Set([...linkedInboxMessageIds(mailbox, opts), ...seenMessageIdsSince(mailbox, sinceIso, { db })]);

  if (opts.fullHistory) {
    await readWindow(gmailHistoryDays({ db, now }), linkedInboxMessageIds(mailbox, opts));
    saveMailboxCursor(mailbox, "followups", { readThrough: nowIso, historyReadAt: nowIso }, { db });
  } else {
    const cursor = getMailboxCursor(mailbox, "followups", { db });
    await readWindow(mailWindowDays(cursor, now), alreadyRead(new Date(now - SEEN_TTL_MS).toISOString()));
    const missedMail = cursor !== undefined && now - Date.parse(cursor.readThrough) > MAX_WINDOW_DAYS * DAY_MS;
    const historyRead = cursor?.historyReadAt != null && !missedMail;
    saveMailboxCursor(mailbox, "followups", { readThrough: nowIso, ...(missedMail ? { historyReadAt: null } : {}) }, { db });
    if (!historyRead) {
      try {
        await readWindow(gmailHistoryDays({ db, now }), alreadyRead(new Date(0).toISOString()));
        saveMailboxCursor(mailbox, "followups", { readThrough: nowIso, historyReadAt: nowIso }, { db });
      } catch (e) {
        // The new mail is in. Older mail continues on the next sweep.
        console.warn(`gigradar gmail follow-ups: older mail for source "${source.id}" is not all read yet: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  sweptMailboxes.add(mailbox);
  return mailbox;
}
