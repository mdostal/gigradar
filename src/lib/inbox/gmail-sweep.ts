import {
  extractBodyText, getGmailAccessToken, gmailApiFetch,
  type GmailMessage, type GmailMessagePart, type GmailMessagesListResponse,
} from "../sources/gmail-digest-source.js";
import { linkedInboxMessageIds, recordInboxMessages } from "../store/inbox-followups.js";
import { getDb } from "../store/db.js";
import { lastOkMailboxRunAt, markMessagesSeen, seenMessageIdsSince } from "../store/mailbox-runs.js";
import type { DbOption } from "../store/gigs.js";
import type { SourceConfig } from "../types.js";
import { recordInboxInteractions } from "../people/inbox.js";
import { NETWORKING_MAIL_KEYWORDS } from "./networking.js";
import { ASSESSMENT_MAIL_KEYWORDS } from "../assessments/providers.js";
import type { InboxMessage } from "./classify.js";

const FOLLOWUP_QUERY = `{application interview maximum limit timeframe cooldown schedule scheduling assessment "coding test" "take-home" "one-way" onboarding availability resume résumé CV project mission opportunity role recruiter "job posting" "please reply" ${[...ASSESSMENT_MAIL_KEYWORDS, ...NETWORKING_MAIL_KEYWORDS].map((word) => `"${word}"`).join(" ")}}`;

/**
 * A message body as the classifiers read it: quoted replies, styles and
 * scripts dropped, tags removed, and the hosts its links point at collected.
 * Shared by the Gmail and IMAP sweeps so both mailboxes classify alike.
 */
export function cleanMailBody(raw: string): { body: string; assessmentDomains: string[]; networkingLinks: string[] } {
  const assessmentDomains: string[] = [];
  const networkingLinks: string[] = [];
  const body = raw.slice(0, 50_000)
    .replace(/<(?:blockquote|style|script)\b[^>]*>[\s\S]*?<\/(?:blockquote|style|script)>/gi, " ")
    .replace(/<a\b[^>]*\bhref=["'](https:\/\/[^"']+)["'][^>]*>\s*(?:rsvp|register(?: now)?|sign up|view (?:the )?event|reply|view (?:the )?post)\s*<\/a>/gi, (anchor, link: string) => {
      networkingLinks.push(link.replace(/&amp;/gi, "&"));
      return anchor;
    })
    .replace(/<a\b[^>]*\bhref=["']https?:\/\/([a-z0-9.-]+)(?=[/?:#"'])[^"']*["'][^>]*>/gi, (anchor, host: string) => {
      assessmentDomains.push(host.toLowerCase());
      return anchor;
    })
    .replace(/<a\b[^>]*\bhref=["'](https:\/\/[^"']+)["'][^>]*>\s*(apply(?: here)?|view (?:job|role)|job (?:posting|link))\s*<\/a>/gi, "$2: $1")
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
  if (message.labelIds?.includes("SENT")) {
    return { id: message.id, threadId: message.threadId, receivedAt, sender: "", subject: "", body: "", sent: true };
  }
  const header = (name: string) => message.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const { body, assessmentDomains, networkingLinks } = cleanMailBody(extractBodyText(message.payload, true) ?? "");
  return { id: message.id, threadId: message.threadId, receivedAt, sender: header("from"), subject: header("subject"), cc: header("cc"), body, assessmentDomains, networkingLinks };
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
/** The shortest and longest window a recurring sweep reads (#454). */
const RECURRING_MIN_DAYS = 14;
const RECURRING_MAX_DAYS = 30;
/** How many message reads one mailbox has in flight at once. */
const FETCH_CONCURRENCY = 4;
/** A message read this recently is not fetched again. */
const SEEN_TTL_MS = DAY_MS;

export interface GmailSweepOptions extends DbOption {
  now?: number;
  /** Read every message back to the oldest application, not just the recent window (#454). */
  fullHistory?: boolean;
}

/**
 * How many days back a sweep of `sourceId` reads (#454). The first sweep
 * of a mailbox, and an explicit `fullHistory` backfill, reach back to the
 * oldest application (at least 120 days). Once the mailbox has been read
 * without error, a recurring sweep reads since that read less two days,
 * at least 14 and at most 30 days: re-reading the whole history on every
 * scan tripped Gmail's rate limit.
 */
export function gmailLookbackDays(sourceId: string, opts: GmailSweepOptions = {}): number {
  const db = opts.db ?? getDb();
  const now = opts.now ?? Date.now();
  const lastOk = opts.fullHistory ? undefined : lastOkMailboxRunAt(sourceId, { db });
  if (lastOk) {
    const sinceDays = Math.ceil((now - Date.parse(lastOk)) / DAY_MS) + 2;
    return Math.min(RECURRING_MAX_DAYS, Math.max(RECURRING_MIN_DAYS, sinceDays));
  }
  const { earliest } = db.prepare("SELECT min(submitted_at) AS earliest FROM applications").get() as { earliest: string | null };
  const days = earliest ? Math.ceil((now - Date.parse(earliest)) / DAY_MS) + 1 : 120;
  return Math.max(120, days);
}

/** Runs `task` over `items`, at most `limit` at a time; results keep the items' order. */
async function mapLimited<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await task(items[index]!) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Reads new application mail from one connected Gmail mailbox; resolves to its address. */
export async function sweepGmailFollowups(
  source: SourceConfig,
  sweptMailboxes: Set<string>,
  opts: GmailSweepOptions = {},
): Promise<string> {
  const accessToken = await getGmailAccessToken(source);
  const signal = AbortSignal.timeout(30_000);
  const profile = await gmailApiFetch("/profile", accessToken, signal) as { emailAddress?: string };
  const mailbox = profile.emailAddress?.toLowerCase();
  if (!mailbox) throw new Error("Gmail follow-ups could not identify the connected mailbox.");
  if (sweptMailboxes.has(mailbox)) return mailbox;

  const db = opts.db ?? getDb();
  const now = opts.now ?? Date.now();
  const seen = linkedInboxMessageIds(mailbox, opts);
  // A full backfill re-reads everything; a recurring sweep skips what it read in the last day.
  const recentlyRead = opts.fullHistory ? new Set<string>() : seenMessageIdsSince(mailbox, new Date(now - SEEN_TTL_MS).toISOString(), { db });
  const collected: InboxMessage[] = [];
  const read: string[] = [];
  const query = new URLSearchParams({ q: `newer_than:${gmailLookbackDays(source.id, { ...opts, db, now })}d ${FOLLOWUP_QUERY}`, maxResults: "100" });
  const readOne = async (id: string): Promise<InboxMessage | undefined> => {
    const raw = await gmailApiFetch(`/messages/${encodeURIComponent(id)}?format=full`, accessToken, signal) as GmailMessage;
    const message = parseGmailMessage(raw);
    if (!message) return undefined;
    const calendar = await readCalendarInvite(raw, (attachmentId) => gmailApiFetch(
      `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`, accessToken, signal,
    ) as Promise<{ data?: string }>);
    return calendar ? { ...message, calendar } : message;
  };
  try {
    do {
      const page = await gmailApiFetch(`/messages?${query}`, accessToken, signal) as GmailMessagesListResponse;
      const ids = (page.messages ?? []).map(({ id }) => id).filter((id) => {
        if (seen.has(id) || recentlyRead.has(id)) return false;
        seen.add(id);
        return true;
      });
      const results = await mapLimited(ids, FETCH_CONCURRENCY, readOne);
      let failure: unknown;
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          failure ??= result.reason;
          return;
        }
        read.push(ids[index]!);
        if (result.value) collected.push(result.value);
      });
      if (failure !== undefined) throw failure;
      if (!page.nextPageToken) break;
      query.set("pageToken", page.nextPageToken);
    } while (!signal.aborted);
    signal.throwIfAborted();
  } finally {
    // Preserve completed reads if Gmail times out partway through a page.
    recordInboxMessages(mailbox, collected, opts, source.id);
    markMessagesSeen(mailbox, read, new Date(now).toISOString(), { db });
    // People memory (#301): attach each message to its sender and company.
    // A failure here must not lose the sweep that was just recorded.
    try {
      recordInboxInteractions(mailbox, collected, opts);
    } catch (e) {
      console.warn(`gigradar people memory: could not record inbox interactions: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  sweptMailboxes.add(mailbox);
  return mailbox;
}
