// Messages an agent wrote for the owner: Gmail and LinkedIn, replies and new
// conversations (PANT-3743). GigRadar files them for approval and releases
// them once. It does not send them.
import { blockedMessage, type MessageAbout } from "../forensics/screen.js";
import { mailboxAddress } from "../scheduling/gmail.js";
import { getGmailAccessToken, gmailApiFetch, type GmailMessage } from "../sources/gmail-digest-source.js";
import type { DbOption } from "../store/gigs.js";
import { getGig } from "../store/index.js";
import { linkedinProfileHandle } from "../store/people.js";
import type { Config } from "../types.js";
import { NO_THREAD, sha256, canonicalJson, type ContactType, type Conversation, type OutgoingMessage } from "../votum/client.js";
import { finishOutreach, getOutreach, refreshApproval, releaseApproval, requestApproval, type OutreachRow } from "./approval.js";
import { approvalOn } from "./marker.js";
import { gmailConversation, outgoing, readConversation } from "./conversation.js";
import { requireHonestLinks } from "./links.js";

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
  again?: boolean;
}

export interface DraftOptions extends DbOption {
  readGmail?: typeof readConnectedThread;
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

async function threadNow(config: Config, channel: string, account: string, read: DraftInput["conversation"], opts: DraftOptions): Promise<Conversation | null> {
  if (!read) return null;
  const gmail = channel === "gmail" ? await (opts.readGmail ?? readConnectedThread)(config, account, read.id) : undefined;
  return gmail ? gmailConversation(read.id, gmail) : readConversation(read.id, read.messages);
}

function requireOn(config: Config, { db }: DbOption) {
  if (!approvalOn(config, { db })) throw new Error("Outreach approval is off, so nothing can be released. Leave the text as a draft for the owner. See docs/outreach-approval.md.");
  if (config.autoFire?.killSwitch) throw new Error("The kill switch is on. Nothing is filed or released.");
}

function view(row: OutreachRow) {
  const { id, state, reason, opening: { message, thread }, createdAt } = row;
  return { id, state, reason, message, threadId: thread?.id ?? null, createdAt };
}

/** The scam check goes by address, so a name alone would slip past it. */
function requireAddress(channel: DraftInput["channel"], person: string) {
  if (channel === "gmail") {
    if (!mailboxAddress(person)) throw new Error("A Gmail recipient needs an email address.");
    return;
  }
  const address = /^https?:\/\//i.test(person) ? person : `https://${person}`;
  const host = URL.canParse(address) ? new URL(address).hostname : "";
  if (!/(^|\.)linkedin\.com$/.test(host) || !linkedinProfileHandle(address).startsWith("linkedin.com/in/")) {
    throw new Error("A LinkedIn recipient needs the address of their profile, such as https://www.linkedin.com/in/name.");
  }
}

function requireNoScam({ channel, account, to, cc = [] }: OutgoingMessage, about: MessageAbout, threadId: string | undefined, opts: DbOption) {
  const thread = !threadId ? undefined : channel === "gmail" ? { account, threadId } : { boardThreadId: threadId };
  if (blockedMessage(opts, [...to, ...cc], about, thread)) throw new Error("This contact, company, gig or conversation is marked as a scam. Do not write to them.");
}

export async function fileDraft(config: Config, input: DraftInput, opts: DraftOptions = {}) {
  requireOn(config, opts);
  const { channel, account, to, cc, subject, body, why, contactType, company, gigKey, conversation } = input;
  [...to, ...(cc ?? [])].forEach((person) => requireAddress(channel, person));
  requireHonestLinks(`${subject ?? ""}\n${body}`);
  const gig = gigKey ? getGig(gigKey, opts) : undefined;
  if (gigKey && !gig) throw new Error(`There is no gig with the key ${gigKey}.`);
  const companies = [...new Set([company, gig?.company].filter((name): name is string => Boolean(name)))];
  const about = { companies, gigKeys: gigKey ? [gigKey] : [] };
  const message = outgoing({ channel, account, to, ...(cc?.length ? { cc } : {}), subject, body }, config.outbound?.asciiOnlyDomains);
  const thread = await threadNow(config, channel, account, conversation, opts);
  requireNoScam(message, about, thread?.id, opts);
  // One request at a time for one conversation, or for one group of people without one.
  const ref = `${channel}:${sha256(canonicalJson([account.toLowerCase(), thread?.id ?? [...to].sort()])).slice(0, 24)}`;
  const row = await requestApproval(config, {
    source: "draft", ref, mode: "on-approval", thread, contactType, message, about,
    why: `${why}\n${companies.length ? `Company: ${companies.join(", ")}.` : "The agent says there is no company behind this contact."}`,
  }, { db: opts.db, again: input.again });
  return view(row);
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
  const { channel, account } = row.opening.message;
  if (!row.about) throw new Error("This draft doesn't say which company it is about. File it again.");
  if (input.conversation && input.conversation.id !== row.opening.thread?.id) throw new Error("This is not the conversation the owner approved the message for.");
  const now = await threadNow(config(), channel, account, input.conversation, opts);
  requireOn(config(), opts);
  // Again and as late as possible: somebody may have been marked since the owner approved it.
  const { about } = draft(id, opts);
  requireNoScam(row.opening.message, about ?? row.about, row.opening.thread?.id, opts);
  const release = await releaseApproval(config(), row, now?.state ?? NO_THREAD, opts);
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
