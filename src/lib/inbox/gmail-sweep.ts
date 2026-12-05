import {
  extractBodyText, getGmailAccessToken, gmailApiFetch,
  type GmailMessage, type GmailMessagesListResponse,
} from "../sources/gmail-digest-source.js";
import { linkedInboxMessageIds, recordInboxMessages } from "../store/inbox-followups.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { SourceConfig } from "../types.js";
import type { InboxMessage } from "./classify.js";

const FOLLOWUP_QUERY = '{application interview assessment "coding test" "take-home" "one-way" onboarding availability resume résumé CV project mission opportunity role recruiter "job posting" "please reply"}';

function parseMessage(message: GmailMessage): InboxMessage | undefined {
  const receivedAt = Number(message.internalDate);
  if (!Number.isSafeInteger(receivedAt) || receivedAt <= 0 || !message.threadId) return undefined;
  if (message.labelIds?.includes("SENT")) {
    return { id: message.id, threadId: message.threadId, receivedAt, sender: "", subject: "", body: "", sent: true };
  }
  const header = (name: string) => message.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const assessmentDomains: string[] = [];
  const body = (extractBodyText(message.payload, true) ?? "").slice(0, 50_000)
    .replace(/<(?:blockquote|style|script)\b[^>]*>[\s\S]*?<\/(?:blockquote|style|script)>/gi, " ")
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
  return { id: message.id, threadId: message.threadId, receivedAt, sender: header("from"), subject: header("subject"), body, assessmentDomains };
}

export async function sweepGmailFollowups(
  source: SourceConfig,
  sweptMailboxes: Set<string>,
  opts: DbOption = {},
): Promise<void> {
  const accessToken = await getGmailAccessToken(source);
  const signal = AbortSignal.timeout(30_000);
  const profile = await gmailApiFetch("/profile", accessToken, signal) as { emailAddress?: string };
  const mailbox = profile.emailAddress?.toLowerCase();
  if (!mailbox) throw new Error("Gmail follow-ups could not identify the connected mailbox.");
  if (sweptMailboxes.has(mailbox)) return;

  const seen = linkedInboxMessageIds(mailbox, opts);
  const collected: InboxMessage[] = [];
  const db = opts.db ?? getDb();
  const { earliest } = db.prepare("SELECT min(submitted_at) AS earliest FROM applications").get() as { earliest: string | null };
  const days = earliest ? Math.ceil((Date.now() - Date.parse(earliest)) / 86_400_000) + 1 : 120;
  const query = new URLSearchParams({ q: `newer_than:${Math.max(120, days)}d ${FOLLOWUP_QUERY}`, maxResults: "100" });
  try {
    do {
      const page = await gmailApiFetch(`/messages?${query}`, accessToken, signal) as GmailMessagesListResponse;
      for (const { id } of page.messages ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        const raw = await gmailApiFetch(`/messages/${encodeURIComponent(id)}?format=full`, accessToken, signal) as GmailMessage;
        const message = parseMessage(raw);
        if (message) collected.push(message);
      }
      if (!page.nextPageToken) break;
      query.set("pageToken", page.nextPageToken);
    } while (!signal.aborted);
    signal.throwIfAborted();
  } finally {
    // Preserve completed reads if Gmail times out partway through a page.
    recordInboxMessages(mailbox, collected, opts, source.id);
  }
  sweptMailboxes.add(mailbox);
}
