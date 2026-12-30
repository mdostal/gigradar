// Messages an agent wrote for the owner: Gmail and LinkedIn, replies and new
// conversations (PANT-3743). GigRadar files them for approval and releases
// them once. It does not send them.
import { blockedMessage, type MessageAbout } from "../forensics/screen.js";
import { mailboxAddress } from "../outbound/recipient.js";
import { getGmailAccessToken, gmailApiFetch, type GmailMessage } from "../sources/gmail-digest-source.js";
import type { DbOption } from "../store/gigs.js";
import { getGig } from "../store/index.js";
import { linkedinProfileHandle } from "../store/people.js";
import type { Config } from "../types.js";
import { MAX_WHY, NO_THREAD, sha256, canonicalJson, type ContactType, type Conversation, type OutgoingMessage } from "../votum/client.js";
import { finishOutreach, getOutreach, refreshApproval, releaseApproval, requestApproval, type OutreachRow } from "./approval.js";
import { approvalOn } from "./marker.js";
import { gmailConversation, gmailMessages, outgoing, pageMessages, readConversation } from "./conversation.js";
import { visibleName, visibleText } from "./visible.js";
import { requireHonestLinks } from "./links.js";
import { assessReply, historyNote, shorten, type ChannelKey, type HistoryMessage, type ReplyAssessment } from "./history.js";
import { readPersonHistory, type GmailReader } from "./history-read.js";

export const OUTREACH_CHANNELS = ["gmail", "linkedin"] as const;

export interface DraftInput {
  channel: (typeof OUTREACH_CHANNELS)[number];
  account: string;
  to: string[];
  cc?: string[];
  subject?: string;
  body: string;
  why: string;
  contactType: ContactType;
  /** The company the contact writes for, for the scam check. Null only when there is none. */
  company: string | null;
  gigKey?: string;
  /** What the agent read, or null when it looked and there is no conversation yet. */
  conversation: { id: string; messages: Conversation["messages"] } | null;
  /** Other channels the agent read for this person (#671), such as LinkedIn or an IMAP mailbox, and those it could not read. */
  history?: {
    read?: Array<{ channel: string; account: string | null; messages: Array<Omit<HistoryMessage, "channel" | "account">> }>;
    unread?: Array<ChannelKey & { reason: string }>;
  };
  /** The owner asked for this message, so it is filed even when the history says to wait or that no reply is needed. */
  ownerAsked?: boolean;
  again?: boolean;
}

export interface DraftOptions extends DbOption {
  readGmail?: typeof readConnectedThread;
  readMailbox?: GmailReader;
}

/** Thrown when the person's history says not to write now. Nothing was filed. */
export class NoDraftError extends Error {
  constructor(readonly assessment: ReplyAssessment) {
    super(`${assessment.verdict === "wait" ? "Wait: no draft." : "No reply needed."} ${assessment.reasons.join(" ")} `
      + "File it with ownerAsked=true only when the owner asked for this message.");
  }
}

/** The thread straight from Gmail when this mailbox is connected, else undefined. */
export async function readConnectedThread(config: Config, account: string, threadId: string): Promise<GmailMessage[] | undefined> {
  const signal = AbortSignal.timeout(20_000);
  for (const source of config.sources.filter((s) => s.enabled && s.kind === "gmail-digest")) {
    const token = await getGmailAccessToken(source);
    const { emailAddress } = await gmailApiFetch("/profile", token, signal) as { emailAddress?: string };
    if (emailAddress?.toLowerCase() !== account.toLowerCase()) continue;
    return (await gmailApiFetch(`/threads/${encodeURIComponent(threadId)}?format=full`, token, signal) as { messages?: GmailMessage[] }).messages ?? [];
  }
  return undefined;
}

/** The conversation as it is now: `thread` as it fits into the owner's request, and `messages` with all of it. */
async function threadNow(config: Config, channel: string, account: string, read: DraftInput["conversation"], opts: DraftOptions): Promise<{ thread: Conversation; messages: Conversation["messages"] } | null> {
  if (!read) return null;
  const gmail = channel === "gmail" ? await (opts.readGmail ?? readConnectedThread)(config, account, read.id) : undefined;
  if (!gmail) return { thread: readConversation(read.id, read.messages), messages: pageMessages(read.messages) };
  const messages = gmailMessages(gmail);
  return { thread: gmailConversation(read.id, gmail, messages), messages };
}

function requireOn(config: Config, { db }: DbOption) {
  if (!approvalOn(config, { db })) throw new Error("Outreach approval is off, so nothing can be released. Leave the text as a draft for the owner. See docs/outreach-approval.md.");
  if (config.autoFire?.killSwitch) throw new Error("The kill switch is on. Nothing is filed or released.");
}

function view(row: OutreachRow) {
  const { id, state, reason, opening: { message, thread }, createdAt } = row;
  return { id, state, reason, message, threadId: thread?.id ?? null, createdAt };
}

/**
 * The one address of a recipient, without the name around it. The scam check,
 * the owner and the release all get exactly this, so what was checked and
 * shown is what is written to.
 */
function recipientAddress(channel: string, person: string): string {
  if (channel === "gmail") {
    const address = mailboxAddress(person);
    if (!address) throw new Error("Every Gmail recipient needs exactly one email address, such as jane@example.com. List several people one by one.");
    return address;
  }
  // As the browser opens it: `/in/a/../b` is the profile of b.
  const address = /^https?:\/\//i.test(person) ? person : `https://${person}`;
  const { hostname = "", pathname = "" } = URL.canParse(address) ? new URL(address) : {};
  const profile = `https://${hostname}${pathname}`;
  if (!/(^|\.)linkedin\.com$/.test(hostname) || !/^\/(?:in|pub)\/[^/]/i.test(pathname) || !/^linkedin\.com\/in\/[^\s/\\?#%,;:@<>]+$/.test(linkedinProfileHandle(profile))) {
    throw new Error("A LinkedIn recipient needs the address of their profile, such as https://www.linkedin.com/in/name, one for each person.");
  }
  return profile;
}

function requireNoScam({ channel, account, to, cc = [] }: OutgoingMessage, about: MessageAbout, threadId: string | undefined, opts: DbOption) {
  const thread = !threadId ? undefined : channel === "gmail" ? { account, threadId } : { boardThreadId: threadId };
  if (blockedMessage(opts, [...to, ...cc], about, thread)) throw new Error("This contact, company, gig or conversation is marked as a scam. Do not write to them.");
}

export async function fileDraft(config: Config, input: DraftInput, opts: DraftOptions = {}) {
  requireOn(config, opts);
  const { channel, account, subject, body, why, contactType, company, gigKey, conversation } = input;
  const [to, cc] = [input.to, input.cc ?? []].map((people) => people.map((person) => recipientAddress(channel, person))) as [string[], string[]];
  requireHonestLinks(`${subject ?? ""}\n${body}`);
  const gig = gigKey ? getGig(gigKey, opts) : undefined;
  if (gigKey && !gig) throw new Error(`There is no gig with the key ${gigKey}.`);
  const companies = [...new Set([company, gig?.company].filter((name): name is string => Boolean(name)))];
  const about = { companies, gigKeys: gigKey ? [gigKey] : [] };
  const message = outgoing({ channel, account, to, ...(cc.length ? { cc } : {}), subject, body }, config.outbound?.asciiOnlyDomains, { emojiInSubject: true });
  const now = await threadNow(config, channel, account, conversation, opts);
  const thread = now?.thread ?? null;
  requireNoScam(message, about, thread?.id, opts);
  // The whole history with this person, on every channel, before anything is filed (#671).
  const own = channel === "gmail" ? { channel: "email", account } : { channel: "linkedin", account };
  const history = await readPersonHistory(config, {
    to: [...to, ...(cc ?? [])],
    read: [...(input.history?.read ?? []), ...(now ? [{ ...own, messages: now.messages }] : conversation === null ? [{ ...own, messages: [] }] : [])],
    unread: input.history?.unread,
    expected: [own],
  }, { db: opts.db, readGmail: opts.readMailbox });
  const assessment = assessReply(history, { ownerAsked: input.ownerAsked });
  if (assessment.verdict !== "reply") throw new NoDraftError(assessment);
  // One request at a time for one conversation, or for one group of people without one.
  const ref = `${channel}:${sha256(canonicalJson([account.toLowerCase(), thread?.id ?? [...to].sort()])).slice(0, 24)}`;
  // The subject itself stays as it is. Votum only warns that it has something hidden, so the owner reads here what.
  const subjectShown = visibleName(message.subject ?? "", 200);
  const facts = `\n${subjectShown.includes("[U+") ? `Subject, with hidden characters written out: ${subjectShown}\n` : ""}${companies.length ? `Company: ${companies.map((name) => visibleName(name, 100)).join(", ")}.` : "The agent says there is no company behind this contact."}\n${historyNote(history, assessment)}`;
  const row = await requestApproval(config, {
    source: "draft", ref, mode: "on-approval", thread, contactType, message, about,
    // Only the agent's own reason is ever shortened, and it shows. What GigRadar found out stays.
    why: `${shorten(visibleText(why), Math.max(MAX_WHY - facts.length, 100))}${facts}`,
    seen: history.seen,
  }, { db: opts.db, again: input.again });
  const { lastSpoke, read, unread } = history;
  return { ...view(row), status: assessment.status, history: { lastSpoke, read, unread, reasons: assessment.reasons, checks: assessment.checks } };
}

function draft(id: number, opts: DbOption): OutreachRow {
  const row = getOutreach(id, opts);
  if (!row) throw new Error(`No outreach message with id ${id}.`);
  return row;
}

export async function readDraft(config: Config, id: number, opts: DbOption & { waitMs?: number } = {}) {
  return view(await refreshApproval(config, draft(id, opts), opts));
}

/** The guard looks for `release` in this answer, and asks Votum itself before it counts (guard/send_guard.py). */
export async function releaseDraft(config: () => Config, id: number, input: { conversation: DraftInput["conversation"]; tabId?: string }, opts: DraftOptions = {}) {
  requireOn(config(), opts);
  const row = await refreshApproval(config(), draft(id, opts), opts);
  if (row.source !== "draft") throw new Error("GigRadar sends this reply itself once it is approved.");
  if (row.state !== "approved") return { released: false as const, ...view(row) };
  const { channel, account, to, cc = [] } = row.opening.message;
  [...to, ...cc].forEach((person) => recipientAddress(channel, person));
  if (!row.about) throw new Error("This draft doesn't say which company it is about. File it again.");
  if (input.conversation && input.conversation.id !== row.opening.thread?.id) throw new Error("This is not the conversation the owner approved the message for.");
  const now = await threadNow(config(), channel, account, input.conversation, opts);
  requireOn(config(), opts);
  // Again and as late as possible: somebody may have been marked since the owner approved it.
  const { about } = draft(id, opts);
  requireNoScam(row.opening.message, about ?? row.about, row.opening.thread?.id, opts);
  const release = await releaseApproval(config(), row, now?.thread.state ?? NO_THREAD, opts);
  if (!release.ok) return { released: false as const, ...view(draft(id, opts)) };
  const { message, threadId, usedAt } = release;
  return {
    released: true as const, id,
    release: { ballotId: row.opening.ballotId, subjectHash: row.subjectHash, message, threadId, usedAt, site: channel === "gmail" ? "mail.google.com" : "www.linkedin.com", tabId: input.tabId ?? null },
    next: channel === "gmail"
      ? "The guard allows one click on Send in this tab within two minutes, after it saw the compose box (docs/outreach-approval.md). Then record the result."
      : "LinkedIn stays blocked for agents. Put the text in the box and leave Send to the owner. Then record the result.",
  };
}

export async function recordDraftResult(config: Config, id: number, outcome: "sent" | "failed" | "unknown", detail: { reference?: string; note?: string }, opts: DbOption = {}) {
  const row = draft(id, opts);
  if (row.source !== "draft") throw new Error("GigRadar records the result of this reply itself.");
  return view(await finishOutreach(config, row, outcome, detail, opts));
}
