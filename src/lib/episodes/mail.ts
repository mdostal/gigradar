// Interview debrief emails as episodes (PANT-2180). The mail sweep hands
// every message it reads to recordDebriefMail(); a message whose subject
// reads as a debrief (the owner's own notes after an interview, an
// interviewer's recap or feedback) is stored as an episode for the
// consolidation queue. Nothing else in the mailbox is kept here.
import { currentMessageBody, type InboxMessage } from "../inbox/classify.js";
import { upsertEpisode, type EpisodeParticipant } from "../store/episodes.js";
import type { DbOption } from "../store/gigs.js";

export const MAIL_SOURCE = "mail";

/** Generic debrief wording. No employer, person or product names belong here. */
export const DEFAULT_DEBRIEF_SUBJECTS: readonly RegExp[] = [
  /\bdebrief\b/i,
  /\binterview\b.{0,30}\b(?:notes|recap|feedback|summary|follow[- ]?up)\b/i,
  /\b(?:notes|recap|feedback|summary)\b.{0,30}\binterview\b/i,
  /\bpost[- ]interview\b/i,
  /\b(?:call|meeting) (?:notes|recap|summary)\b/i,
];

export function isDebriefMail(message: Pick<InboxMessage, "subject">, patterns: readonly RegExp[] = DEFAULT_DEBRIEF_SUBJECTS): boolean {
  return patterns.some((pattern) => pattern.test(message.subject));
}

/** "Robin Vale <robin@acme.test>" → { name, email }. */
export function parseSender(sender: string): EpisodeParticipant | null {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(sender);
  const email = (match ? match[2] : sender).trim().toLowerCase();
  const name = match?.[1]?.trim() || email;
  return email || name ? { name, email: email.includes("@") ? email : null } : null;
}

/**
 * Stores each debrief message in `messages` as an episode keyed by the
 * mailbox and message id; a re-read message changes nothing. Returns how
 * many were new.
 */
export function recordDebriefMail(
  mailbox: string,
  messages: readonly InboxMessage[],
  opts: DbOption & { now?: string; patterns?: readonly RegExp[] } = {},
): number {
  let added = 0;
  for (const message of messages) {
    if (!isDebriefMail(message, opts.patterns)) continue;
    const body = currentMessageBody(message).trim();
    if (!body) continue;
    const sender = parseSender(message.sender);
    const fromOwner = message.sent === true || (!!sender?.email && sender.email === mailbox.toLowerCase());
    const participants: EpisodeParticipant[] = sender ? [{ ...sender, owner: fromOwner }] : [];
    const { status } = upsertEpisode(
      {
        source: MAIL_SOURCE,
        externalId: `${mailbox.toLowerCase()}:${message.id}`,
        occurredAt: new Date(message.receivedAt).toISOString(),
        title: message.subject.trim() || "Interview debrief",
        participants,
        body: `# ${message.subject.trim() || "Interview debrief"}\n\n${body}\n`,
        metadata: { threadId: message.threadId, fromOwner },
      },
      { db: opts.db, now: opts.now },
    );
    if (status === "inserted") added++;
  }
  return added;
}
