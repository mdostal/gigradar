import { gmailMime } from "../outbound/mime.js";
import { getValidAccessToken, loadTokenSet } from "../auth/oauth2.js";
import { GMAIL_SEND_PROVIDER, GMAIL_SEND_SCOPE } from "../auth/oauth-providers/gmail.js";
import { resolveOAuthClientCredentials } from "../auth/oauth-credentials.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { getGmailAccessToken, gmailApiFetch, type GmailMessage } from "../sources/gmail-digest-source.js";
import type { SourceConfig } from "../types.js";
import type { SchedulingRequest } from "./requests.js";

/** What a reply in an existing Gmail thread needs: scheduling replies and assessment replies (PANT-1966) both use it. */
export type GmailReplyTarget = Pick<SchedulingRequest, "account" | "threadId" | "messageId" | "sender" | "receivedAt" | "draft">;

/** `full` also reads the texts, for the owner's approval (PANT-3743). */
export async function readGmailSchedulingThread(source: SourceConfig, request: GmailReplyTarget, signal: AbortSignal, full = false):
  Promise<{ original: GmailMessage; replied: boolean; messages?: GmailMessage[] }> {
  const token = await getGmailAccessToken(source);
  const profile = await gmailApiFetch("/profile", token, signal) as { emailAddress?: string };
  if (profile.emailAddress?.toLowerCase() !== request.account) throw new Error("The Gmail read connection belongs to another mailbox.");
  const thread = await gmailApiFetch(`/threads/${encodeURIComponent(request.threadId)}?format=${full ? "full" : "metadata"}`, token, signal) as { messages?: GmailMessage[] };
  const messages = thread.messages;
  const original = messages?.find((message) => message.id === request.messageId);
  if (!messages || !original) throw new Error("The original scheduling message is missing from Gmail.");
  return {
    original,
    messages,
    replied: messages.some((message) => message.labelIds?.includes("SENT") && Number(message.internalDate) >= request.receivedAt),
  };
}

const addressPattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;

export function mailboxAddress(value: string): string | undefined {
  const email = (/<([^<>]+)>\s*$/.exec(value)?.[1] ?? value).trim();
  return addressPattern.test(email) ? email.toLowerCase() : undefined;
}

export async function prepareGmailDelivery(source: SourceConfig, request: GmailReplyTarget, original: GmailMessage, signal: AbortSignal, asciiOnlyDomains?: string[]) {
  const header = (name: string) => original.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const to = mailboxAddress(header("from"));
  const messageId = header("message-id").trim();
  const subject = header("subject").replace(/[\r\n]/g, " ");
  if (!to || to !== mailboxAddress(request.sender) || !addressPattern.test(request.account) ||
      !/^<[^<>\s]+>$/.test(messageId) || !request.draft) {
    throw new Error("Gmail did not provide the headers required to reply in this thread.");
  }
  const references = header("references").match(/<[^<>\s]+>/g)?.slice(-10) ?? [];
  const mime = (message: { subject?: string; body: string }) => gmailMime({
    from: request.account, recipient: to, subject: message.subject ?? "", body: message.body, asciiOnlyDomains,
    threadHeaders: [`In-Reply-To: ${messageId}`, `References: ${[...references, messageId].join("\r\n ")}`],
  });
  const draft = { subject, body: request.draft };
  mime(draft); // Refuses an unsafe text before Gmail is asked for anything.
  const provider = GMAIL_SEND_PROVIDER;
  const backend = sessionBackendFrom(source);
  const stored = await loadTokenSet(provider, source.id, backend);
  if (!stored.scope.split(/\s+/).includes(GMAIL_SEND_SCOPE)) throw new Error("Enable Gmail sending in Mail settings.");
  const { clientId, clientSecret } = resolveOAuthClientCredentials(source.id, provider);
  const token = await getValidAccessToken(provider, source.id, backend, clientId, clientSecret);
  const identity = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${token}` }, signal,
  });
  if (!identity.ok) throw new Error("Gmail sending consent needs to be renewed.");
  const { email, verified_email } = await identity.json() as { email?: string; verified_email?: boolean };
  if (!verified_email || email?.toLowerCase() !== request.account) throw new Error("The Gmail send consent belongs to another mailbox.");
  return async (message: { subject?: string; body: string } = draft) => {
    const raw = mime(message);
    const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ threadId: request.threadId, raw }), signal,
    });
    if (!response.ok) throw new Error(`Gmail send returned HTTP ${response.status}.`);
    const { id } = await response.json() as { id?: string };
    if (!id) throw new Error("Gmail did not return a delivery reference.");
    return id;
  };
}
