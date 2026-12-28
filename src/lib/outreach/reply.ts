// The owner's approval in front of a Gmail reply that GigRadar sends itself:
// scheduling and assessment replies (PANT-3743). Used only while the setting is on.
import type { DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";
import type { GmailMessage } from "../sources/gmail-digest-source.js";
import type { GmailReplyTarget } from "../scheduling/gmail.js";
import { mailboxAddress } from "../scheduling/gmail.js";
import type { OutgoingMessage } from "../votum/client.js";
import { finishOutreach, releaseApproval, requestApproval, type OutreachRow, type OutreachSource } from "./approval.js";
import { gmailConversation, outgoing } from "./conversation.js";

export interface ReplyThread {
  original: GmailMessage;
  messages?: GmailMessage[];
}

export interface ReplyRequest {
  source: Extract<OutreachSource, "scheduling" | "assessment">;
  ref: string;
  mode: "on-approval" | "auto";
  why: string;
}

function conversationOf(target: GmailReplyTarget, thread: ReplyThread) {
  if (!thread.messages) throw new Error("The Gmail thread was not read in full.");
  return gmailConversation(target.threadId, thread.messages);
}

/** The reply's request with Votum, up to date. Go on only when its state is `approved`. */
export async function replyApproval(config: Config, reply: ReplyRequest, target: GmailReplyTarget, thread: ReplyThread,
  opts: DbOption & { again?: boolean; resume?: boolean }): Promise<OutreachRow | undefined> {
  const to = mailboxAddress(target.sender);
  if (!to || !target.draft) throw new Error("The reply has no recipient or no text.");
  const subject = thread.original.payload?.headers?.find((h) => h.name.toLowerCase() === "subject")?.value?.replace(/[\r\n]/g, " ");
  return requestApproval(config, {
    ...reply, contactType: "lead", thread: conversationOf(target, thread),
    message: outgoing({ channel: "email", account: target.account, to: [to], subject, body: target.draft }, config.outbound?.asciiOnlyDomains),
  }, opts);
}

export type ReplyOutcome =
  | { result: "sent"; reference: string }
  /** Nothing was sent. The draft stays. */
  | { result: "not-released"; code: string }
  /** Nobody knows. Never sent again. */
  | { result: "check-send" };

/**
 * Takes the permission and sends exactly the released message. `thread` is
 * the thread as it is now. `stillAllowed` is asked once more after the
 * release, so that a kill switch set meanwhile still counts.
 */
export async function sendReleased(config: () => Config, approval: OutreachRow, target: GmailReplyTarget, thread: ReplyThread,
  deliver: (message: OutgoingMessage) => Promise<string>, stillAllowed: () => boolean, opts: DbOption): Promise<ReplyOutcome> {
  const release = await releaseApproval(config(), approval, conversationOf(target, thread).state, opts);
  if (!release.ok) return release.lost ? { result: "check-send" } : { result: "not-released", code: release.code };
  if (!stillAllowed()) {
    await finishOutreach(config(), approval, "failed", { note: "Stopped by the policy or the kill switch before sending." }, opts);
    return { result: "not-released", code: "policy" };
  }
  let reference: string;
  try {
    reference = await deliver(release.message);
  } catch {
    await finishOutreach(config(), approval, "unknown", { note: "Gmail gave no delivery reference." }, opts);
    return { result: "check-send" };
  }
  await finishOutreach(config(), approval, "sent", { reference }, opts);
  return { result: "sent", reference };
}
