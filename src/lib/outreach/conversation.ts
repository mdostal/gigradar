// A Gmail thread as the owner sees it when they are asked to approve a reply (PANT-3743).
import { requireSafeOutbound, verifyOutboundDraft } from "../outbound/sanitize.js";
import { gmailMessageBodies, type GmailMessage } from "../sources/gmail-digest-source.js";
import { canonicalJson, sha256, type Conversation, type OutgoingMessage } from "../votum/client.js";
import { visibleAt, visibleFrom } from "./visible.js";
import { addressesIn, notIn, readHtmlMail, saysTheSame, workForOneMail, type HtmlMail, type MailLink, type Work } from "./links.js";

/** Votum's limit for a whole conversation, counting `from`, `at` and `text`. */
const MAX_CONVERSATION = 40_000;
/** How much of a message may be notes about its links. */
const MAX_LINK_NOTES = 10_000;
const CUT = "\n[GigRadar cut this message here. Open the thread to read the rest.]";

type Entry = Conversation["messages"][number];

/** The newest messages that fit, oldest first. Only the newest one is ever cut, and it says so. */
function newest(messages: Entry[]): Entry[] {
  const kept: Entry[] = [];
  let room = MAX_CONVERSATION;
  for (const message of [...messages].reverse()) {
    const entry = { ...message, text: message.text.trim() ? message.text : "[no text]" };
    const head = visibleFrom(entry.from).length + visibleAt(entry.at).length; // As Votum gets them.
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

/** Sender or time on one line, still with its hidden characters. They are written out when it goes to Votum. */
const oneLine = (text: string) => text.replace(/[\t\n\r ]+/g, " ").replace(/^ | $/g, "") || "unknown";

/** A link of one version of the mail: the formatted one or the AMP one. */
type VersionLink = MailLink & { version: string };

/** One line for each link, the misleading ones first. Never leaves one out without saying so. */
function linkNotes(links: VersionLink[]): string[] {
  const lines = [...new Set([...links.filter((link) => link.misleading), ...links.filter((link) => !link.misleading)]
    .map(({ label, shown, version }) => `In the ${version}, ${label ? `the link "${label}"` : "a link"} opens ${shown}`))];
  let room = MAX_LINK_NOTES;
  const fit = lines.findIndex((line) => (room -= line.length) < 0);
  if (fit < 0) return lines;
  return [...lines.slice(0, fit), `${lines.length - fit} more links of the formatted versions are not listed here. Open the thread to see them.`];
}

/** One line with the texts of attributes that the shown text lacks. */
export function extraNotes(version: string, extras: string[]): string[] {
  if (extras.length === 0) return [];
  let room = MAX_LINK_NOTES;
  const fit = extras.findIndex((extra) => (room -= extra.length + 4) < 0);
  const listed = extras.slice(0, fit < 0 ? undefined : fit).map((extra) => `"${extra}"`).join(", ");
  return [`In the ${version}, pictures, fields or hints also say: ${listed}${fit < 0 ? "" : ` and ${extras.length - fit} more. Open the thread to read them.`}`];
}

const FORMATTED = "formatted version";
const AMP = "AMP version (Gmail shows it for some senders)";

/** A note for every text part that GigRadar did not read. */
export function partNotes({ unreadHtml, hidden }: Pick<ReturnType<typeof gmailMessageBodies>, "unreadHtml" | "hidden">): string[] {
  const one = hidden.length === 1;
  return [
    ...(unreadHtml ? ["GigRadar could not read the formatted version of this mail. Open the thread to read it."] : []),
    ...(hidden.length ? [`GigRadar did not read ${one ? "one more part" : `${hidden.length} more parts`} of this mail with text, such as an attached file. Open the thread to read ${one ? "it" : "them"}.`] : []),
  ];
}

/** Several formatted parts as one. Each is read by itself, so a broken tag in one can't hide the next. */
function readParts(parts: string[], work: Work): HtmlMail {
  const mails = parts.map((part) => readHtmlMail(part, work));
  return {
    text: mails.map(({ text }) => text).join("\n"), words: mails.map(({ words }) => words).join("\n"),
    extras: [...new Set(mails.flatMap(({ extras }) => extras))], links: mails.flatMap(({ links }) => links), unclosed: mails.some(({ unclosed }) => unclosed),
  };
}

/**
 * The mail as the owner reads it. Mail programs show the formatted version,
 * so what only that one says or opens is told first. So is what only the
 * AMP version says or opens, and every text part GigRadar did not read.
 */
function mailText(payload: GmailMessage["payload"]): string {
  const { plain, html, amp, unreadHtml, hidden } = gmailMessageBodies(payload);
  const notes = partNotes({ unreadHtml, hidden });
  const noted = (text: string) => [...notes.map((note) => `[GigRadar: ${note}]`), text].join("\n");
  const work = workForOneMail();
  const versions = [
    ...(html.length === 0 ? [] : [{ version: FORMATTED, mail: readParts(html, work) }]),
    ...(amp.length === 0 ? [] : [{ version: AMP, mail: readParts(amp, work) }]),
  ];
  for (const { version, mail } of versions) {
    if (mail.unclosed) notes.push(`The ${version} of this mail is broken, unusual or too large, so some of its text may be missing here. Open the thread to read it.`);
  }
  // Without plain text, the first version is the text, with every link written out.
  const [first, ...others] = plain === undefined ? versions : [undefined, ...versions];
  const text = plain ?? first?.mail.text ?? "";
  const words = plain ?? first?.mail.words ?? "";
  const known = new Set([...addressesIn(text), ...(first?.mail.links ?? []).map(({ key }) => key)]);
  for (const { version, mail } of others.filter((other) => other !== undefined)) {
    if (!saysTheSame(words, mail.words)) notes.push(`The ${version} of this mail says something else than this text. Open the thread to read it.`);
    notes.push(...extraNotes(version, notIn(text, mail.extras)));
  }
  const links = others.flatMap((other) => other ? other.mail.links.map((link) => ({ ...link, version: other.version })) : []);
  notes.push(...linkNotes(links.filter((link) => link.misleading || !known.has(link.key))));
  return noted(text);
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
  return conversation(id, sha256(canonicalJson(words)), messages.map((message) => ({ ...message, from: oneLine(message.from), at: oneLine(message.at) })));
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
