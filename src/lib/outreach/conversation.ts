// A Gmail thread as the owner sees it when they are asked to approve a reply (PANT-3743).
import { requireSafeOutbound, verifyOutboundDraft } from "../outbound/sanitize.js";
import { gmailMessageBodies, type GmailMessage } from "../sources/gmail-digest-source.js";
import { canonicalJson, sha256, type Conversation, type OutgoingMessage } from "../votum/client.js";
import { readHtmlMail, sameWords } from "./links.js";

/** Votum's limit for a whole conversation, counting `from`, `at` and `text`. */
const MAX_CONVERSATION = 40_000;
const MAX_FROM = 320;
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

/** The mail as the owner reads it. Mail programs show the formatted version, so what only that one says or opens is told first. */
function mailText(payload: GmailMessage["payload"]): string {
  const { plain, html } = gmailMessageBodies(payload);
  if (html === undefined) return plain ?? "";
  const mail = readHtmlMail(html);
  if (plain === undefined) return mail.text;
  const notes = [
    ...(sameWords(plain, mail.words) ? [] : ["The formatted version of this mail says something else than this text. Open the thread to read it."]),
    ...mail.misleading.slice(0, 10).map((link) => `In the formatted version, the link ${link}`),
  ];
  return [...notes.map((note) => `[GigRadar: ${note}]`), plain].join("\n");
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
