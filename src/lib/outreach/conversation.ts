// A Gmail thread as the owner sees it when they are asked to approve a reply (PANT-3743).
import { requireSafeOutbound, verifyOutboundDraft } from "../outbound/sanitize.js";
import { gmailMessageBodies, type GmailMessage, type HiddenPart } from "../sources/gmail-digest-source.js";
import { canonicalJson, sha256, type Conversation, type OutgoingMessage } from "../votum/client.js";
import { addressesIn, readHtmlMail, sameWords, type MailLink } from "./links.js";

/** Votum's limit for a whole conversation, counting `from`, `at` and `text`. */
const MAX_CONVERSATION = 40_000;
const MAX_FROM = 320;
/** How much of a message may be notes about its links. */
const MAX_LINK_NOTES = 10_000;
const MAX_PART_NOTES = 10;
const CUT = "\n[GigRadar cut this message here. Open the thread to read the rest.]";

type Entry = Conversation["messages"][number];

/** The newest messages that fit, oldest first. Only the newest one is ever cut, and it says so. */
function newest(messages: Entry[]): Entry[] {
  const kept: Entry[] = [];
  let room = MAX_CONVERSATION;
  for (const message of [...messages].reverse()) {
    const entry = { ...message, text: message.text.trim() ? message.text : "[no text]" };
    const head = entry.from.length + entry.at.length;
    if (head + entry.text.length > room) {
      if (kept.length > 0) break;
      entry.text = entry.text.slice(0, room - head - CUT.length) + CUT;
    }
    room -= head + entry.text.length;
    kept.unshift(entry);
    if (kept.length === 1_000) break;
  }
  return kept;
}

function conversation(id: string, state: string, messages: Entry[]): Conversation {
  if (messages.length === 0) throw new Error("This conversation has no messages.");
  return { id, state, unanswered: messages.at(-1)!.mine, messages: newest(messages) };
}

const oneLine = (text: string) => text.replace(/[\p{Cc}\u2028\u2029\s]+/gu, " ").trim().slice(0, MAX_FROM) || "unknown";

/** One line for each link, the misleading ones first. Never leaves one out without saying so. */
function linkNotes(links: MailLink[]): string[] {
  const lines = [...new Set([...links.filter((link) => link.misleading), ...links.filter((link) => !link.misleading)]
    .map(({ label, shown }) => `In the formatted version, ${label ? `the link "${label}"` : "a link"} opens ${shown}`))];
  let room = MAX_LINK_NOTES;
  const fit = lines.findIndex((line) => (room -= line.length) < 0);
  if (fit < 0) return lines;
  return [...lines.slice(0, fit), `${lines.length - fit} more links of the formatted version are not listed here. Open the thread to see them.`];
}

/** One line for each text part that the owner doesn't see here. */
export function partNotes(parts: HiddenPart[]): string[] {
  const short = (text: string) => oneLine(text.replace(/[\p{Cf}"[\]]/gu, "")).slice(0, 100);
  const lines = parts.slice(0, MAX_PART_NOTES).map(({ type, name, unread }) =>
    unread && type === "text/html" ? "GigRadar could not read the formatted version of this mail. Open the thread to read it."
      : unread ? `GigRadar could not read a part of this mail (${short(type)}). Open the thread to read it.`
        : `This mail has another part that is not shown here: ${name ? `"${short(name)}" ` : ""}(${short(type)}). Open the thread to read it.`);
  const more = parts.length - lines.length;
  return more > 0 ? [...lines, `${more} more parts of this mail are not shown here. Open the thread to read them.`] : lines;
}

/** The mail as the owner reads it. Mail programs show the formatted version, so what only that one says or opens is told first. */
function mailText(payload: GmailMessage["payload"]): string {
  const { plain, html, hidden } = gmailMessageBodies(payload);
  const unread = partNotes(hidden);
  const mails = html.map(readHtmlMail);
  if (mails.some((mail) => mail.unclosed)) unread.push("The formatted version of this mail has a broken tag that can hide the text after it. Open the thread to read it.");
  const noted = (notes: string[], text: string) => [...notes.map((note) => `[GigRadar: ${note}]`), text].join("\n");
  if (mails.length === 0) return noted(unread, plain ?? "");
  if (plain === undefined) return noted(unread, mails.map((mail) => mail.text).join("\n"));
  const inText = addressesIn(plain);
  return noted([
    ...unread,
    ...(sameWords(plain, mails.map((mail) => mail.words).join("\n")) ? [] : ["The formatted version of this mail says something else than this text. Open the thread to read it."]),
    ...linkNotes(mails.flatMap((mail) => mail.links).filter((link) => link.misleading || !inText.has(link.key))),
  ], plain);
}

/** The state covers every message id, so any new or removed message changes it. Unsent drafts do not count. */
export function gmailConversation(threadId: string, messages: GmailMessage[]): Conversation {
  const sent = messages.filter((message) => !message.labelIds?.includes("DRAFT"));
  return conversation(threadId, sha256(canonicalJson(sent.map(({ id }) => id).sort())), sent.map((message) => {
    return {
      from: oneLine(message.payload?.headers?.find((h) => h.name.toLowerCase() === "from")?.value ?? ""),
      at: message.internalDate ? new Date(Number(message.internalDate)).toISOString() : "unknown time",
      text: mailText(message.payload),
      mine: Boolean(message.labelIds?.includes("SENT")),
    };
  }));
}

/**
 * A conversation an agent read on a page. The times are left out of the state:
 * pages show them as "yesterday", which changes by itself.
 */
export function readConversation(id: string, messages: Entry[]): Conversation {
  const words = messages.map(({ from, text, mine }) => ({ from: oneLine(from), mine, text: text.replace(/\s+/g, " ").trim() }));
  return conversation(id, sha256(canonicalJson(words)), messages.map((message) => ({ ...message, from: oneLine(message.from), at: oneLine(message.at).slice(0, 40) })));
}

/** The message exactly as it will go out, so that the owner approves that text and not an earlier one. */
export function outgoing(message: OutgoingMessage, asciiOnlyDomains?: string[]): OutgoingMessage {
  const checked = message.to.concat(message.cc ?? []).map((recipient) =>
    verifyOutboundDraft({ recipient, platform: message.channel, subject: message.subject?.trim(), body: message.body, asciiOnlyDomains }));
  checked.forEach(({ warnings }) => requireSafeOutbound(warnings));
  const strictest = checked.find(({ profile }) => profile === "ascii-strict") ?? checked[0]!;
  const { subject: _subject, ...rest } = message;
  return { ...rest, ...(strictest.subject ? { subject: strictest.subject } : {}), body: strictest.body };
}
