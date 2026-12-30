// Reads one person's history across every channel GigRadar can reach (#671):
// every connected Gmail mailbox (sent mail and drafts included), what people
// memory recorded from boards and the owner, and what an agent read itself
// (LinkedIn, an IMAP mailbox). A channel nobody read is named, never skipped.
import { imapMailboxAddress } from "../inbox/imap-sweep.js";
import { isMailboxSource, isSignInError } from "../inbox/mailboxes.js";
import { getGmailAccessToken, gmailApiFetch, gmailMessageBodies, type GmailMessage } from "../sources/gmail-digest-source.js";
import { mailboxAddress } from "../outbound/recipient.js";
import type { DbOption } from "../store/gigs.js";
import { findPersonByHandle, linkedinProfileHandle, listInteractions, type StoredPerson } from "../store/people.js";
import type { Config, SourceConfig } from "../types.js";
import { extraNotes, oneLine, partNotes } from "./conversation.js";
import { notIn, readHtmlMail, saysTheSame, workForOneMail } from "./links.js";
import { buildPersonHistory, messageMarks, type ChannelKey, type ChannelRead, type HistoryMessage, type PersonHistory } from "./history.js";

const MAX_MAIL = 50;
const PARALLEL = 5;

/** The people a message goes to, as people memory knows them, with every address and profile they have. */
export function recipients(addresses: string[], opts: DbOption = {}) {
  const emails = new Set<string>();
  const profiles = new Set<string>();
  const people = new Map<number, StoredPerson>();
  for (const address of addresses) {
    const email = mailboxAddress(address);
    const linkedin = !email && /linkedin\.com\//i.test(address);
    const handle = linkedin ? linkedinProfileHandle(address) : email;
    if (!handle) throw new Error("Expected a mailbox address or LinkedIn profile.");
    (linkedin ? profiles : emails).add(handle);
    const person = findPersonByHandle({ channel: linkedin ? "linkedin" : "email", handle }, opts);
    if (person) people.set(person.id, person);
  }
  for (const person of people.values()) {
    for (const { channel, handle } of person.handles) {
      if (channel === "email") emails.add(handle);
      if (channel === "linkedin") profiles.add(linkedinProfileHandle(handle));
    }
  }
  return { emails: [...emails], profiles: [...profiles], people: [...people.values()] };
}

const header = (message: GmailMessage, name: string) => message.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";

const DIFFERS = "The formatted version of this mail says something else than this text. Open the thread to read it.";

function mailMessage(account: string, message: GmailMessage): HistoryMessage {
  const { plain, html, amp, unreadHtml, hidden } = gmailMessageBodies(message.payload);
  const work = workForOneMail();
  const mails = (html.length ? html : amp).map((part) => readHtmlMail(part, work));
  const formatted = mails.map(({ words }) => words).join("\n");
  const text = (plain ?? formatted).trim();
  const extras = notIn(text, [...new Set(mails.flatMap((mail) => mail.extras))]);
  const differs = plain !== undefined && mails.length > 0 && !saysTheSame(plain, formatted);
  // An invitation or a contact card next to the text says nothing new. Anything else that was not read could be the answer itself (#768).
  const partial = differs || mails.some(({ unclosed }) => unclosed) || (!text ? unreadHtml || hidden.length > 0 : hidden.some(({ type }) => !/^text\/(?:calendar|(?:x-)?vcard)$/.test(type)));
  const draft = Boolean(message.labelIds?.includes("DRAFT"));
  return {
    channel: "email", account,
    from: oneLine(header(message, "from")),
    at: message.internalDate ? new Date(Number(message.internalDate)).toISOString() : "unknown time",
    text: [...[...partNotes({ unreadHtml, hidden }), ...(differs ? [DIFFERS] : []), ...extraNotes("formatted version", extras)].map((note) => `[GigRadar: ${note}]`), text].join("\n").trim(),
    mine: draft || Boolean(message.labelIds?.includes("SENT")),
    ...(draft ? { draft } : {}), ...(partial ? { partial } : {}),
  };
}

export interface GmailReader {
  (source: SourceConfig, emails: string[], signal: AbortSignal): Promise<{ account: string; messages: GmailMessage[]; /** The mailbox has older ones that were not read. */ more?: boolean }>;
}

/** Everything to and from these addresses in one Gmail mailbox, drafts included, newest {@link MAX_MAIL}. */
export const readGmailMailbox: GmailReader = async (source, emails, signal) => {
  const token = await getGmailAccessToken(source);
  const { emailAddress } = await gmailApiFetch("/profile", token, signal) as { emailAddress?: string };
  const q = emails.map((email) => `from:${email} OR to:${email} OR cc:${email}`).join(" OR ");
  const list = await gmailApiFetch(`/messages?${new URLSearchParams({ q, maxResults: String(MAX_MAIL) })}`, token, signal) as { messages?: { id: string }[]; nextPageToken?: string };
  const ids = (list.messages ?? []).map(({ id }) => id);
  const messages: GmailMessage[] = new Array(ids.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, ids.length) }, async () => {
    while (next < ids.length) {
      const index = next++;
      messages[index] = await gmailApiFetch(`/messages/${encodeURIComponent(ids[index]!)}?format=full`, token, signal) as GmailMessage;
    }
  }));
  return { account: emailAddress?.toLowerCase() ?? source.id, messages: messages.reverse(), more: Boolean(list.nextPageToken) };
};

/** One read per mailbox the owner connected. A mailbox GigRadar can't read comes back as an error with the reason. */
export async function readMailboxes(config: Config, emails: string[], readGmail: GmailReader = readGmailMailbox): Promise<ChannelRead[]> {
  const reads: ChannelRead[] = [];
  for (const source of config.sources.filter((s) => s.enabled && isMailboxSource(s))) {
    if (source.kind === "imap-mailbox") {
      reads.push({ channel: "email", account: imapMailboxAddress(source) ?? source.id, error: "GigRadar doesn't read history from IMAP mailboxes yet. Read it and pass it in history.read." });
      continue;
    }
    if (emails.length === 0) continue;
    try {
      const { account, messages, more } = await readGmail(source, emails, AbortSignal.timeout(60_000));
      reads.push({
        channel: "email", account, messages: messages.map((message) => mailMessage(account, message)),
        source: source.id, ...(more ? { newest: MAX_MAIL } : {}),
      });
    } catch (error) {
      // The reason only, never the error text: it may quote what Google sent back.
      reads.push({ channel: "email", account: source.id, source: source.id, error: isSignInError(error) ? "The mailbox's sign-in no longer works." : "The mailbox could not be read." });
    }
  }
  return reads;
}

/**
 * Messages people memory recorded from boards and from the owner, each source as channel "memory:<source>".
 * They are summaries, so they never count as a read of LinkedIn or a mailbox. Mail is left out: the mailboxes are read themselves.
 */
export function recordedMessages(people: StoredPerson[], opts: DbOption = {}): ChannelRead[] {
  if (people.length === 0) return [];
  const rows = listInteractions({ personIds: people.map(({ id }) => id), kinds: ["inbound-message", "outbound-message", "board-thread"] }, opts)
    .filter((row) => !/^(?:mail|email|gmail|imap)\b/i.test(row.source)).reverse();
  const bySource = new Map<string, HistoryMessage[]>();
  for (const row of rows) {
    const name = people.find(({ id }) => id === row.personId)?.name ?? "them";
    const list = bySource.get(row.source) ?? [];
    list.push({ channel: `memory:${row.source}`, account: null, from: row.kind === "outbound-message" ? "the owner" : name, at: row.occurredAt, text: row.summary, mine: row.kind === "outbound-message", recorded: true });
    bySource.set(row.source, list);
  }
  return [...bySource].map(([source, messages]) => ({ channel: `memory:${source}`, account: null, messages }));
}

export interface HistoryRequest {
  /** Email addresses and LinkedIn profile links of the person. */
  to: string[];
  /** Channels the caller read itself, such as LinkedIn or an IMAP mailbox. */
  read?: Array<{ channel: string; account: string | null; messages: Array<Omit<HistoryMessage, "channel" | "account">> }>;
  /** Channels the caller tried and could not read. */
  unread?: Array<ChannelKey & { reason: string }>;
  /** Channels the draft needs, such as the one it goes out on. */
  expected?: ChannelKey[];
}

/** The person's whole history. LinkedIn is expected whenever the person has a profile on file or the message goes there. */
export async function readPersonHistory(config: Config, request: HistoryRequest, opts: DbOption & { readGmail?: GmailReader } = {}): Promise<PersonHistory> {
  const { emails, profiles, people } = recipients(request.to, opts);
  const supplied: ChannelRead[] = (request.read ?? []).map(({ channel, account, messages }) =>
    ({ channel, account, messages: messages.map((message) => ({ ...message, channel, account })) }));
  const mail = await readMailboxes(config, emails, opts.readGmail);
  const same = (a: ChannelKey, b: ChannelKey) => a.channel === b.channel && a.account?.toLowerCase() === b.account?.toLowerCase();
  // A whole mailbox GigRadar read beats one thread the caller read there; what the caller read stands in for a mailbox GigRadar could not read.
  const reads = [
    ...mail.filter((read) => !("error" in read) || !supplied.some((s) => same(s, read))),
    ...supplied.filter((read) => !mail.some((m) => "messages" in m && same(m, read))),
    ...recordedMessages(people, opts),
    ...(request.unread ?? []).map(({ channel, account, reason }) => ({ channel, account, error: reason })),
  ];
  const expected = [...(request.expected ?? []), ...(profiles.length > 0 ? [{ channel: "linkedin", account: null }] : [])];
  const history = buildPersonHistory(reads, expected.filter((key) => key.channel !== "linkedin" || !reads.some((read) => read.channel === "linkedin" && "messages" in read)), emails);
  // What the caller read counts as seen also when the mailbox itself stands in for it. The next time that mailbox may fail.
  return { ...history, seen: { ...history.seen, messages: messageMarks([...reads, ...supplied]) } };
}

/** The history of one funnel contact: their address and profile, and the channels GigRadar can't read (LinkedIn, the phone) named as expected. */
export function contactHistory(config: Config, opts: DbOption & { readGmail?: GmailReader } = {}) {
  return (contact: { email?: string; linkedin?: string; phone?: string }) => readPersonHistory(config, {
    to: [contact.email, contact.linkedin].filter((to): to is string => Boolean(to)),
    expected: [...(contact.linkedin ? [{ channel: "linkedin", account: null }] : []), ...(contact.phone ? [{ channel: "phone", account: null }] : [])],
  }, opts);
}
