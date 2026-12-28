// Messages an agent wrote for the owner: Gmail and LinkedIn, replies and new
// conversations (PANT-3743). GigRadar files them for approval and releases
// them once. It does not send them.
import { knownScam } from "../forensics/screen.js";
import { getGmailAccessToken, gmailApiFetch, type GmailMessage } from "../sources/gmail-digest-source.js";
import type { DbOption } from "../store/gigs.js";
import { getGig } from "../store/index.js";
import type { Config } from "../types.js";
import { NO_THREAD, sha256, canonicalJson, type ContactType, type Conversation } from "../votum/client.js";
import { finishOutreach, getOutreach, refreshApproval, releaseApproval, requestApproval, type OutreachRow } from "./approval.js";
import { approvalOn } from "./marker.js";
import { gmailConversation, outgoing, readConversation } from "./conversation.js";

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

export async function fileDraft(config: Config, input: DraftInput, opts: DraftOptions = {}) {
  requireOn(config, opts);
  const { channel, account, to, cc, subject, body, why, contactType, gigKey, conversation } = input;
  const company = gigKey ? getGig(gigKey, opts)?.company : undefined;
  if ([...to, ...(cc ?? [])].some((person) => knownScam(opts, company, person, gigKey))) throw new Error("This contact is marked as a scam. Do not write to them.");
  const thread = await threadNow(config, channel, account, conversation, opts);
  // One request at a time for one conversation, or for one group of people without one.
  const ref = `${channel}:${sha256(canonicalJson([account.toLowerCase(), thread?.id ?? [...to].sort()])).slice(0, 24)}`;
  const row = await requestApproval(config, {
    source: "draft", ref, mode: "on-approval", thread, contactType, why,
    message: outgoing({ channel, account, to, ...(cc?.length ? { cc } : {}), subject, body }, config.outbound?.asciiOnlyDomains),
  }, { db: opts.db, again: input.again });
  return view(row!);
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
  if ([...to, ...cc].some((person) => knownScam(opts, undefined, person))) throw new Error("This contact is marked as a scam. Do not write to them.");
  if (input.conversation && input.conversation.id !== row.opening.thread?.id) throw new Error("This is not the conversation the owner approved the message for.");
  const now = await threadNow(config(), channel, account, input.conversation, opts);
  requireOn(config(), opts);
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
