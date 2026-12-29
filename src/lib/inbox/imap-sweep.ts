// The inbox sweep for a mailbox read over IMAP (#294). It reads the same
// kind of mail the Gmail sweep does and hands it to the same store
// (`recordInboxMessages`), so outcomes, deadlines, assessments and leads
// work the same whichever way the mailbox is connected.
//
// Inbox reads and scheduling checks of the Sent folder are read-only.
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { linkedInboxMessageIds, recordInboxMessages } from "../store/inbox-followups.js";
import type { SourceConfig } from "../types.js";
import type { InboxMessage } from "./classify.js";
import { cleanMailBody } from "./gmail-sweep.js";
import { imapDate, withImap, type ImapConnection, type ImapSession } from "./imap-client.js";
import type { SchedulingRequest } from "../scheduling/requests.js";
import { NETWORKING_MAIL_KEYWORDS } from "./networking.js";
import { ASSESSMENT_MAIL_KEYWORDS } from "../assessments/providers.js";
import { parseMail } from "./mime.js";

// The Gmail sweep's FOLLOWUP_QUERY, as ASCII words an IMAP server can search for.
const KEYWORDS = [
  "application", "interview", "schedule", "scheduling", "assessment", "coding test", "take-home", "one-way", "onboarding", "availability",
  "maximum", "limit", "timeframe", "cooldown",
  "resume", "CV", "project", "mission", "opportunity", "role", "recruiter", "job posting", "please reply", ...ASSESSMENT_MAIL_KEYWORDS, ...NETWORKING_MAIL_KEYWORDS,
];
/** Messages read in one sweep, newest first; the rest wait for the next one. */
const MAX_MESSAGES_PER_SWEEP = 200;
const FETCH_BATCH = 20;
const MAX_MESSAGE_BYTES = 500_000;

export type ImapOptions = DbOption & { now?: number; connect?: ImapConnection["connect"] };

/**
 * The connection an `imap-mailbox` source describes. `source` must come from
 * `loadConfig()` (or have had its password reference resolved by the
 * caller): `imapPassword` is used as the password itself. Throws, without
 * the password, when a setting is missing.
 */
export function imapConnectionFrom(source: SourceConfig): ImapConnection {
  const setting = (key: string) => {
    const value = source.settings?.[key];
    return typeof value === "string" ? value.trim() : "";
  };
  const host = setting("imapHost");
  const user = setting("imapUser");
  const password = typeof source.settings?.imapPassword === "string" ? source.settings.imapPassword : "";
  const port = Number(source.settings?.imapPort ?? 993);
  if (!host || !user) throw new Error(`gigradar imap: source "${source.id}" needs a server and a username -- set them in /config.`);
  if (!password || /^(env|portunus):/.test(password)) throw new Error(`gigradar imap: source "${source.id}" has no app password set -- set it in /config.`);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`gigradar imap: source "${source.id}" has an invalid port.`);
  return { host, port, user, password };
}

/** The address an IMAP mailbox receives mail at: its username, or `user@host` when the username is not an address. */
export function imapMailboxAddress(source: SourceConfig): string | undefined {
  const user = typeof source.settings?.imapUser === "string" ? source.settings.imapUser.trim().toLowerCase() : "";
  const host = typeof source.settings?.imapHost === "string" ? source.settings.imapHost.trim().toLowerCase() : "";
  if (!user) return undefined;
  return user.includes("@") ? user : host ? `${user}@${host}` : undefined;
}

function searchCriteria(sinceMs: number): string {
  const keys = KEYWORDS.map((word) => `TEXT "${word}"`);
  return `SINCE ${imapDate(sinceMs)} ${keys.slice(0, -1).map((key) => `OR ${key}`).join(" ")} ${keys.at(-1)}`;
}

/** Signs in and opens INBOX: the one read that proves a mailbox is connected. Resolves to the message count. */
export async function verifyImapMailbox(source: SourceConfig, opts: Pick<ImapOptions, "connect"> = {}): Promise<number> {
  return withImap({ ...imapConnectionFrom(source), connect: opts.connect }, async (session) => (await session.examine("INBOX")).exists);
}

async function readNew(session: ImapSession, seen: Set<string>, sinceMs: number): Promise<InboxMessage[]> {
  const { uidValidity } = await session.examine("INBOX");
  const idOf = (uid: number) => `imap-${uidValidity}-${uid}`;
  const uids = (await session.search(searchCriteria(sinceMs))).filter((uid) => !seen.has(idOf(uid))).slice(-MAX_MESSAGES_PER_SWEEP);
  const messages: InboxMessage[] = [];
  for (let i = 0; i < uids.length; i += FETCH_BATCH) {
    for (const fetched of await session.fetch(uids.slice(i, i + FETCH_BATCH), MAX_MESSAGE_BYTES)) {
      const mail = parseMail(fetched.raw);
      const receivedAt = fetched.internalDate ?? mail.date;
      if (!receivedAt || receivedAt <= 0) continue;
      const id = idOf(fetched.uid);
      const { body, assessmentDomains, networkingLinks } = cleanMailBody(mail.text ?? mail.html ?? "");
      const calendar = mail.calendar && /BEGIN:VCALENDAR/i.test(mail.calendar) ? mail.calendar : undefined;
      messages.push({
        id,
        // A reply names the message that began its thread first; a first message is its own thread.
        threadId: mail.references[0] ?? mail.messageId ?? id,
        receivedAt, sender: mail.from, subject: mail.subject, cc: mail.cc, body, assessmentDomains, networkingLinks,
        ...(calendar ? { calendar } : {}),
        ...(mail.mailingList ? { mailingList: true } : {}),
      });
    }
  }
  return messages;
}

/** Check the Sent folder by the Message-ID at the root of the conversation. */
export async function readImapSchedulingReply(source: SourceConfig, request: SchedulingRequest): Promise<boolean> {
  if (imapMailboxAddress(source) !== request.account || !/^<[^<>"\\\s]+>$/.test(request.threadId)) {
    throw new Error("The IMAP thread has no usable Message-ID.");
  }
  const folder = typeof source.settings?.imapSentFolder === "string" ? source.settings.imapSentFolder : "Sent";
  return withImap(imapConnectionFrom(source), async (session) => {
    await session.examine(folder);
    const ids = await session.search(`OR HEADER References "${request.threadId}" HEADER In-Reply-To "${request.threadId}"`);
    for (let i = 0; i < ids.length; i += FETCH_BATCH) {
      const messages = await session.fetch(ids.slice(i, i + FETCH_BATCH), MAX_MESSAGE_BYTES);
      if (messages.some((message) => {
        const mail = parseMail(message.raw);
        return mail.references.includes(request.threadId) && (message.internalDate ?? mail.date ?? 0) >= request.receivedAt;
      })) return true;
    }
    return false;
  });
}

/** Reads new application mail from one IMAP mailbox; resolves to its address. */
export async function sweepImapFollowups(source: SourceConfig, sweptMailboxes: Set<string>, opts: ImapOptions = {}): Promise<string> {
  const connection = imapConnectionFrom(source);
  const mailbox = imapMailboxAddress(source)!;
  if (sweptMailboxes.has(mailbox)) return mailbox;

  const db = opts.db ?? getDb();
  const now = opts.now ?? Date.now();
  const { earliest } = db.prepare("SELECT min(submitted_at) AS earliest FROM applications").get() as { earliest: string | null };
  const days = Math.max(120, earliest ? Math.ceil((now - Date.parse(earliest)) / 86_400_000) + 1 : 120);
  const seen = linkedInboxMessageIds(mailbox, opts);
  const messages = await withImap({ ...connection, connect: opts.connect }, (session) => readNew(session, seen, now - days * 86_400_000));
  recordInboxMessages(mailbox, messages, opts, source.id);
  sweptMailboxes.add(mailbox);
  return mailbox;
}

/** Reads recent digest bodies through an existing IMAP connection, without changing message flags. */
export async function readImapDigestBodies(
  source: SourceConfig, senders: string[], matchesSender: (from: string) => boolean, opts: ImapOptions = {},
): Promise<string[]> {
  const keys = senders.filter((sender) => /^[\x20-\x7e]+$/.test(sender))
    .map((sender) => `FROM "${sender.replace(/[\\"]/g, "\\$&")}"`);
  if (keys.length === 0) return [];
  const criteria = `SINCE ${imapDate((opts.now ?? Date.now()) - 30 * 86_400_000)} ${keys.map((key, index) =>
    index < keys.length - 1 ? `OR ${key}` : key).join(" ")}`;
  return withImap({ ...imapConnectionFrom(source), connect: opts.connect }, async (session) => {
    await session.examine("INBOX");
    const uids = (await session.search(criteria)).slice(-FETCH_BATCH);
    if (uids.length === 0) return [];
    return (await session.fetch(uids, MAX_MESSAGE_BYTES)).flatMap(({ raw }) => {
      const { from, html, text } = parseMail(raw);
      const address = from.match(/<([^<>]+)>\s*$/)?.[1] ?? from;
      const body = html || text;
      return body && matchesSender(address.trim()) ? [body] : [];
    });
  });
}
