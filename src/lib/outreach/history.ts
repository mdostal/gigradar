// One conversation history per person across every channel: LinkedIn, every
// mailbox, sent mail and unsent drafts (#671). It is built before any draft to
// that person, so that a reply is never written from one thread alone, and it
// goes to Cardea with the draft as context. The pure part says who spoke last,
// which channels could not be read, and whether a reply is wanted at all.
import { createHash } from "node:crypto";
import { visibleAt, visibleName } from "./visible.js";
import { hasNewsletterFooter, isAutomatedSender } from "../inbox/automated-sender.js";

export interface HistoryMessage {
  /** "email", "linkedin", or where a recorded message came from, such as "tracker:contra". */
  channel: string;
  /** The owner's mailbox or profile it was read from, when there is one. */
  account: string | null;
  from: string;
  /** As read. Pages write "yesterday", which is kept as it is and has no place on the timeline. */
  at: string;
  text: string;
  /** The owner wrote it. */
  mine: boolean;
  /** An unsent draft of the owner's. It never counts as said. */
  draft?: boolean;
  /** Only a summary from people memory, not the words. */
  recorded?: boolean;
  /** Someone else wrote it, such as a scheduling robot with the person in copy. It stays in the history but speaks for nobody. */
  thirdParty?: boolean;
  /** Part of it is not in `text`, such as an attached mail. A note in the text names it. */
  partial?: boolean;
  /** Only its start was read, because it is too long. */
  shortened?: boolean;
}

/** One channel as it was read, or why it could not be. */
export type ChannelRead =
  | { channel: string; account: string | null; messages: HistoryMessage[]; /** Only this many of the newest messages were read, and there are more. */ newest?: number; source?: string }
  /** `source`: the mailbox in the settings. While it can't be read, its address may not be known. */
  | { channel: string; account: string | null; error: string; source?: string };

export interface ChannelKey {
  channel: string;
  account: string | null;
}

export interface LastSpoke {
  who: "owner" | "them";
  channel: string;
  account: string | null;
  at: string;
  from: string;
}

export interface PersonHistory {
  /** Said messages, oldest first. Messages without a readable time keep their place within their channel. */
  messages: HistoryMessage[];
  /** The owner's unsent drafts to this person, anywhere. */
  drafts: HistoryMessage[];
  lastSpoke: LastSpoke | null;
  read: ChannelKey[];
  unread: Array<ChannelKey & { reason: string }>;
  /** Every channel was read and the order is known. A draft from an incomplete history is never ready. */
  complete: boolean;
  /** Who spoke last across channels is known, not guessed from a time that can't be read. */
  orderKnown: boolean;
  /** Why the history is not complete, in plain words. */
  gaps: string[];
  /** What is left out or cut because of a limit, in plain words. The draft can still be ready, but nobody is left to guess. */
  limits: string[];
  seen: Seen;
}

/**
 * What a history was made from, to tell later whether another one has anything
 * new for the owner. Messages are hashes. A channel is its names: the address,
 * and the mailbox in the settings.
 */
export interface Seen {
  messages: string[];
  read: string[][];
  unread: string[][];
  /** Read only in part, because of the limit for one mailbox. */
  cut: string[][];
}

/** A text of at most this many characters. A longer one keeps its two ends, such as a name and the address after it. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = Math.floor(max / 3);
  return `${startOf(text, max - end - 3)} \u2026 ${text.slice(-end).replace(/^[\udc00-\udfff]/, "")}`;
}

/** The first characters of a text, without half of an emoji at the end. */
export const startOf = (text: string, length: number) => text.slice(0, length).replace(/[\ud800-\udbff]$/, "");

/** From when to when these messages are. They are in order, the oldest first. */
function when(messages: Pick<HistoryMessage, "at">[]): string {
  const [first, last] = [messages[0]!, messages.at(-1)!].map(({ at }) => visibleAt(at));
  return first === last ? first! : `${first} to ${last}`;
}

/** From whom these messages are and from when to when. */
export function whoAndWhen(messages: Pick<HistoryMessage, "from" | "at">[]): string {
  const senders = new Map<string, number>();
  // Counted by the whole name: two long ones can look the same once they are cut.
  for (const { from } of messages) senders.set(from, (senders.get(from) ?? 0) + 1);
  const named = [...senders].slice(0, MAX_SENDERS).map(([from, count]) => `"${visibleName(from, MAX_NAME, true)}" (${count})`);
  if (senders.size > MAX_SENDERS) named.push(`and ${senders.size - MAX_SENDERS} more`);
  return `from ${named.join(", ")}, ${when(messages)}`;
}

const MAX_TEXT = 4_000;
const MAX_MESSAGES = 200;
/** How much of a message is read. What is kept is cut far shorter anyway, and a huge mail must not stall the split. */
const MAX_READ = 20_000;
/** How long a name, and a list of names, can be in the lines below the reason. Votum takes 2,000 characters for all of it. */
const MAX_NAME = 100;
const MAX_NAMES = 150;
/** How many senders of left-out messages are named. */
const MAX_SENDERS = 5;

const sameKey = (a: ChannelKey, b: ChannelKey) =>
  a.channel === b.channel && (a.account ?? "").toLowerCase() === (b.account ?? "").toLowerCase();
const label = ({ channel, account }: ChannelKey) => visibleName(account ? `${channel} (${account})` : channel, MAX_NAME);
/** The names that fit into `max` characters, and how many more there are. */
function named(names: string[], max: number): string {
  let room = max;
  const fit = names.findIndex((name, index) => (room -= name.length + 2) < 0 && index > 0);
  return fit < 0 ? names.join(", ") : `${names.slice(0, fit).join(", ")} and ${names.length - fit} more`;
}
/** What the message itself says: quoted earlier mail and a signature are cut, so they can't speak for the sender. */
export function ownWords(text: string): string {
  const start = text.slice(0, MAX_READ);
  // Outlook quotes below a "From: <address> / Sent: …" block, often under a rule of underscores, without ">".
  const head = (start.split(/(?:^|\n)(?:[- \t]*(?:Original Message|Forwarded message)|[ \t]*-- ?\r?\n)/i)[0] ?? "")
    .split(/(?:^|\n)(?:_{8,}[ \t]*\r?\n)?From: [^\n]{0,320}[<@][^\n]{0,320}\r?\n(?:Sent|Date): /)[0] ?? "";
  // Quoted lines and their "On … wrote:" line go, the answers between them stay.
  // A header may wrap onto a second line, after its date and before the address or "wrote:".
  const lines = head.split(/\r?\n/);
  const header = (line: string) => /^\s*On \S.{0,250}\d.{0,250}wrote:\s*$/i.test(line);
  const wrapped = (first: string, second = "") => /^\s*On \S.{0,250}\d/i.test(first) && !header(second) && /^\s*(?:[^<>]{0,120}<[^<>\s@]+@[^<>\s]+>\s*)?wrote:\s*$/i.test(second);
  const kept = lines.filter((line, i) => !/^\s*>/.test(line) && !header(line) && !wrapped(line, lines[i + 1]) && !(i > 0 && wrapped(lines[i - 1]!, line)));
  const own = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return own || text;
}

const senderAddress = (from: string) => from.match(/<([^<>\s]+@[^<>\s]+)>/)?.[1]?.toLowerCase() ?? from.match(/^\s*([^\s<>]+@[^\s<>]+)\s*$/)?.[1]?.toLowerCase();

const time = (at: string) => {
  const ms = /\d{4}-\d{2}-\d{2}/.test(at) ? Date.parse(at) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

/** Puts the messages of several channels on one timeline. Messages with no readable time stay behind the last timed one before them. */
function timeline(channels: HistoryMessage[][]): HistoryMessage[] {
  const keyed = channels.flatMap((messages) => {
    let last = -Infinity;
    return messages.map((message, index) => {
      const at = time(message.at);
      if (at !== null) last = at;
      return { message, at: at ?? last, index };
    });
  });
  return keyed.sort((a, b) => a.at - b.at || a.index - b.index).map(({ message }) => message);
}

const channelName = ({ channel, account }: ChannelKey) => `${channel} ${(account ?? "").toLowerCase()}`;

/**
 * The same message gives the same mark each time it is read. A mail never
 * changes, and GigRadar reads it in two ways, so its sender and its time to the
 * second stand for it. Elsewhere the text counts, and a time only if it is one:
 * "yesterday" changes by itself.
 */
function messageMark(message: HistoryMessage): string {
  const { channel, from, at, text, recorded } = message;
  const what = channel === "email" && /\dT\d{2}:\d{2}:\d{2}/.test(at) && time(at) !== null
    ? [senderAddress(from) ?? from] : [recorded ? "" : from, message.mine, text];
  return createHash("sha256").update(JSON.stringify([channelName(message), time(at), ...what])).digest("hex").slice(0, 24);
}

export function messageMarks(reads: ChannelRead[]): string[] {
  return [...new Set(reads.flatMap((read) => ("messages" in read ? read.messages.filter((message) => !message.draft)
    .map((message) => messageMark({ ...message, channel: message.channel || read.channel, account: message.account ?? read.account })) : [])))].sort();
}

/**
 * The history from what was read. `expected` names every channel that should
 * have been read: one that has neither a read nor an error is unread too.
 * `addresses` are the person's email addresses: mail from any other address is someone else's.
 */
export function buildPersonHistory(reads: ChannelRead[], expected: ChannelKey[] = [], addresses: string[] = []): PersonHistory {
  const theirs = new Set(addresses.map((address) => address.toLowerCase()));
  // Mail the owner sent from another of their mailboxes has no SENT label where it arrives.
  const owners = new Set(reads.flatMap(({ account }) => (account?.includes("@") ? [account.toLowerCase()] : [])));
  const ok = reads.filter((read): read is Extract<ChannelRead, { messages: HistoryMessage[] }> => "messages" in read);
  const read: ChannelKey[] = [];
  for (const { channel, account } of ok) if (!read.some((key) => sameKey(key, { channel, account }))) read.push({ channel, account });
  const unread: PersonHistory["unread"] = [];
  const miss = (key: ChannelKey, reason: string) => {
    if (!read.some((done) => sameKey(done, key)) && !unread.some((gap) => sameKey(gap, key))) unread.push({ ...key, reason });
  };
  for (const failed of reads) if ("error" in failed) miss({ channel: failed.channel, account: failed.account }, failed.error);
  for (const { channel, account } of expected) miss({ channel, account }, "Nobody read this channel.");

  const clip = (message: HistoryMessage): HistoryMessage => {
    const text = ownWords(message.text);
    const sender = message.mine ? undefined : senderAddress(message.from);
    const mine = message.mine || (sender !== undefined && owners.has(sender) && !theirs.has(sender));
    return {
      ...message, mine, text: text.length > MAX_TEXT ? `${startOf(text, MAX_TEXT)}\n[cut]` : text,
      ...(text.length > MAX_TEXT || message.text.length > MAX_READ ? { shortened: true } : {}),
      ...(!mine && sender && theirs.size > 0 && !theirs.has(sender) ? { thirdParty: true } : {}),
    };
  };
  const channels = ok.map((r) => r.messages.map((message) => clip({ ...message, channel: message.channel || r.channel, account: message.account ?? r.account })));
  const said = channels.map((messages) => messages.filter((message) => !message.draft)).filter((messages) => messages.length > 0);
  const all = timeline(said);
  const messages = all.slice(-MAX_MESSAGES);
  const left = all.slice(0, -MAX_MESSAGES);
  const drafts = timeline(channels.map((messages) => messages.filter((message) => message.draft)));

  const gaps = unread.map((gap) => `Could not read ${label(gap)}: ${gap.reason}`);
  // Who spoke last is only known when the last message of every channel but one has a time.
  const untimed = said.filter((messages) => time(messages.at(-1)!.at) === null);
  const orderKnown = said.length <= 1 || untimed.length === 0;
  if (!orderKnown) {
    gaps.push(`The times on ${[...new Set(untimed.map((messages) => label(messages.at(-1)!)))].join(", ")} can't be read, so who spoke last across channels is a guess.`);
  }
  for (const { channel, account, from, at } of messages.filter((message) => message.partial)) {
    gaps.push(`Part of the message from ${from} on ${label({ channel, account })} (${at}) could not be read.`);
  }
  const shortened = messages.filter((message) => message.shortened);
  const cut = ok.filter((channel) => channel.newest);
  const limits = [
    ...(cut.length ? [`Only the newest ${cut[0]!.newest} mails with this person were read in ${named(cut.map(({ account }) => visibleName(account ?? "a mailbox", MAX_NAME)), MAX_NAMES)}. The older ones are not in the history.`] : []),
    ...(left.length ? [`${left.length} earlier ${left.length === 1 ? "message is" : "messages are"} not in the history: ${when(left)}.`] : []),
    ...(shortened.length ? [`Only the start of ${shortened.length} long ${shortened.length === 1 ? "message" : "messages"} was read for the history: ${when(shortened)}.`] : []),
  ];
  const last = messages.filter((message) => !message.thirdParty).at(-1);
  const names = (key: ChannelKey) => [channelName(key), ...reads.flatMap((read) => (read.source && sameKey(read, key) ? [`source ${read.source}`] : []))];
  const seen: Seen = {
    messages: messageMarks(reads),
    read: read.map(names), unread: unread.map(names), cut: cut.map(names),
  };
  return {
    messages, drafts, read, unread, gaps, limits, seen, orderKnown, complete: gaps.length === 0,
    lastSpoke: last ? { who: last.mine ? "owner" : "them", channel: last.channel, account: last.account, at: last.at, from: last.from } : null,
  };
}

/**
 * Should anyone write now?
 * - `reply`: yes. `ready` only when the history is complete.
 * - `wait`: the owner's message is the last one and nobody answered.
 * - `no-reply-needed`: a greeting already returned, or an automated or sales sequence.
 */
export type ReplyVerdict = "reply" | "wait" | "no-reply-needed";

export type ReplyCheck = "company-and-sender";

export interface ReplyAssessment {
  verdict: ReplyVerdict;
  /** What a draft is marked: ready, incomplete (some channel unread), or none at all. */
  status: "ready" | "incomplete" | "no-draft";
  reasons: string[];
  checks: Array<{ check: ReplyCheck; reason: string }>;
}

const FOLLOW_UP = /\b(?:following up|follow(?:ing)?[- ]up on|circling back|circle back|bump(?:ing)? (?:this|it)|floating this|just checking in|haven'?t heard back|closing the loop|last (?:email|note|try|attempt)|in case (?:you missed|this got buried)|any thoughts on my)\b/i;
const PLEASANTRY = /^(?:hi|hello|hey|dear|thanks?|thank|thx|nice|great|good|glad|pleasure|likewise|cheers|welcome|congrat\w*|happy|meet|meeting|connect\w*|best|regards|talk|soon|wishes|new|year|holidays?)$/i;
const FILLER = /^(?:to|too|you|your|as|well|very|much|again|and|for|the|a|it|all|same|here|back|so|of|with|me|i|i'm|im|be|is|was|in|touch)$/i;

/** A message that only greets or thanks: short, no question, little else. */
export function isPleasantry(text: string): boolean {
  const body = text.replace(/\s+/g, " ").trim();
  if (!body || body.length > 160 || body.includes("?")) return false;
  const words = body.split(/[\s,.!;:()-]+/).filter(Boolean);
  const kind = words.filter((word) => PLEASANTRY.test(word)).length;
  // A name and a sign-off fit; anything more is saying something.
  return kind > 0 && words.filter((word) => !PLEASANTRY.test(word) && !FILLER.test(word)).length <= 2;
}

/** The other side's messages look like an automated or sales sequence, not a person writing to the owner. */
export function isSequence(history: PersonHistory): string | undefined {
  const spoken = history.messages.filter((message) => !message.thirdParty);
  const theirs = spoken.filter((message) => !message.mine && !message.recorded);
  const latest = theirs.at(-1);
  if (!latest) return undefined;
  // Only the latest: one automated note from a third party earlier on says nothing about the person now.
  if (isAutomatedSender(latest.from)) return "The latest message comes from an automated or bulk mailer.";
  if (hasNewsletterFooter(latest.text)) return "The latest message carries an unsubscribe or newsletter footer.";
  const ownerWrote = spoken.some((message) => message.mine);
  let streak = 0;
  for (const message of [...spoken].reverse()) {
    if (message.mine) break;
    streak++;
  }
  if (!ownerWrote && streak >= 2 && theirs.slice(1).some((message) => FOLLOW_UP.test(message.text))) {
    return "They sent several messages with \"following up\" style nudges and the owner never wrote: a sales sequence.";
  }
  return undefined;
}

/** Cold outreach (they wrote first) that calls the job a "mandate": check the company and the sender before anything else. */
function mandateCheck(history: PersonHistory): string | undefined {
  const spoken = history.messages.filter((message) => !message.thirdParty);
  const first = spoken.find((message) => !message.recorded);
  if (!first || first.mine) return undefined;
  const said = spoken.find((message) => !message.mine && /\bmandates?\b/i.test(message.text));
  return said ? `Cold outreach from ${visibleName(said.from, MAX_NAME)} calls the job a "mandate". Check that the company exists and that the sender works there before replying.` : undefined;
}

export function assessReply(history: PersonHistory, opts: { ownerAsked?: boolean } = {}): ReplyAssessment {
  const checks: ReplyAssessment["checks"] = [];
  const mandate = mandateCheck(history);
  if (mandate) checks.push({ check: "company-and-sender", reason: mandate });

  const reasons: string[] = [];
  let verdict: ReplyVerdict = "reply";
  const spoken = history.messages.filter((message) => !message.thirdParty);
  const last = spoken.at(-1);
  const previous = spoken.at(-2);
  const sequence = isSequence(history);
  if (sequence) {
    verdict = "no-reply-needed";
    reasons.push(sequence);
  } else if (last?.mine) {
    verdict = "wait";
    reasons.push(`The owner's message on ${label(last)} (${last.at}) is the last one and nobody has answered it.`);
  } else if (last && previous?.mine && isPleasantry(previous.text) && isPleasantry(last.text)) {
    verdict = "no-reply-needed";
    reasons.push(`${last.from} only returned the greeting on ${label(last)} (${last.at}).`);
  }
  if (verdict !== "reply" && !sequence && !history.orderKnown) {
    // A guessed order never refuses a draft: the draft goes ahead, marked incomplete.
    reasons.push(`${reasons.pop()} But who spoke last across channels is a guess, so this is not a refusal.`);
    verdict = "reply";
  }
  if (history.drafts.length > 0) {
    reasons.push(`The owner already has ${history.drafts.length} unsent draft(s) to this person, on ${[...new Set(history.drafts.map(label))].join(", ")}.`);
  }
  if (verdict !== "reply" && opts.ownerAsked) {
    reasons.push("The owner asked for a draft anyway.");
    verdict = "reply";
  }
  reasons.push(...history.gaps, ...history.limits);
  return { verdict, status: verdict !== "reply" ? "no-draft" : history.complete ? "ready" : "incomplete", reasons, checks };
}

/** What Cardea gets with a draft: the whole history and what GigRadar made of it. Plain JSON, no secrets. */
export interface CardeaContext {
  lastSpoke: LastSpoke | null;
  read: ChannelKey[];
  unread: PersonHistory["unread"];
  complete: boolean;
  verdict: ReplyVerdict;
  status: ReplyAssessment["status"];
  reasons: string[];
  checks: ReplyAssessment["checks"];
  messages: HistoryMessage[];
  drafts: HistoryMessage[];
}

export function cardeaContext(history: PersonHistory, assessment: ReplyAssessment): CardeaContext {
  const { lastSpoke, read, unread, complete, messages, drafts } = history;
  const { verdict, status, reasons, checks } = assessment;
  return { lastSpoke, read, unread, complete, verdict, status, reasons, checks, messages, drafts };
}

/** The history in a few lines, for the owner's approval screen. */
export function historyNote(history: PersonHistory, assessment: ReplyAssessment): string {
  const { lastSpoke } = history;
  const missing = [...history.unread.map(label), ...(history.messages.some((message) => message.partial) ? ["part of a mail"] : [])];
  return [
    lastSpoke ? `Last message: ${lastSpoke.who === "owner" ? "the owner" : visibleName(lastSpoke.from, MAX_NAME)}, on ${label(lastSpoke)}, ${visibleAt(lastSpoke.at)}.` : "No earlier messages with this person on any channel read.",
    `Read: ${named(history.read.map(label), MAX_NAMES) || "nothing"}.`,
    ...(assessment.status === "incomplete" ? [`INCOMPLETE, not ready: ${named(missing, MAX_NAMES) || "order unknown"} could not be read.`] : []),
    ...history.limits.map((limit) => `NOT IN FULL: ${limit}`),
    ...assessment.checks.map(({ reason }) => `CHECK: ${reason}`),
  ].join("\n");
}

/**
 * Whether the owner has something new to know since a request with `before`:
 * a message, a channel that could not be read and that the request neither had
 * read nor named, or a mailbox over its limit that it did not name. A history
 * that was only read worse than before has nothing new, and nor has a better
 * one without another message.
 */
export function hasNews(before: Seen, now: Seen): boolean {
  const messages = new Set(before.messages);
  const unread = new Set(before.unread.flat());
  const known = new Set([...before.read.flat(), ...unread]);
  const cut = new Set([...before.cut.flat(), ...unread]);
  return now.messages.some((message) => !messages.has(message))
    || now.unread.some((names) => !names.some((name) => known.has(name)))
    || now.cut.some((names) => !names.some((name) => cut.has(name)));
}
