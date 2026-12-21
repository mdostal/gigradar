export interface InboxMessage {
  id: string;
  threadId: string;
  receivedAt: number;
  sender: string;
  cc?: string;
  networkingLinks?: string[];
  subject: string;
  body: string;
  /** The text of the message's calendar invite (an iCalendar part or .ics attachment), when it has one. */
  calendar?: string;
  sent?: boolean;
  to?: string;
  sentLink?: "promised-link" | "delivered-link";
  /** It has a `List-Unsubscribe` header: a newsletter, a notification or another list mail. */
  mailingList?: boolean;
  assessmentDomains?: string[];
}

export type InboxClassification =
  | { kind: "waiting-on-me"; action: string }
  | { kind: "closed"; reason: ClosureReason; action: null }
  | { kind: "decline" | "confirmation" | "pitch-or-scam"; action: null };

export function isInboxConfirmation(text: string): boolean {
  return /\b(?:thank you|thanks) for (?:applying|submitting your application)\b|\b(?:we (?:have )?received your application|application (?:was |has been )?(?:received|submitted successfully))\b/i.test(text);
}

const CV_REQUEST = /\b(?:send|share|attach|provide|upload)\b.{0,40}\b(?:resume|résumé|cv)\b/i;

const ACTIONS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:complete|finish|continue|submit)\s+(?:(?:your|the|this|online|official|remaining|an?)\s+){0,4}\b(?:application|form)\b|\bapplication\b.{0,40}\b(?:incomplete|unfinished)\b|\b(?:incomplete|unfinished) application\b/i, "Complete the application using the instructions in Gmail."],
  [/\b(?:schedule|book|select|choose|confirm)\b.{0,60}\b(?:interview|call|time slot)\b/i, "Schedule or confirm the interview or call in Gmail."],
  [/\b(?:complete|take|finish)\b.{0,50}\b(?:assessment|screening|onboarding|profile)\b/i, "Complete the requested assessment, screening, or profile steps in Gmail."],
  [/\b(?:reply|respond)\b.{0,50}\bavailability\b|\b(?:confirm|share|provide)\b.{0,30}\b(?:your )?availability\b/i, "Reply with your availability in Gmail."],
  [/\b(?:reply|respond)\b.{0,50}\b(?:interest|questions)\b|\b(?:invited|invitation)\b.{0,60}\b(?:project|mission|opportunity)\b/i, "Review the opportunity and reply in Gmail."],
  [/\b(?:please|could you|can you|would you)\s+(?:reply|respond|get back to (?:me|us))\b/i, "Review the recruiter’s request and reply in Gmail."],
  [CV_REQUEST, "Provide the requested résumé through the instructions in Gmail."],
];

export function currentMessageBody(message: InboxMessage): string {
  return message.body
    .split(/(?:^|\n)\s*(?:On .{0,250}wrote:|>+\s|[- ]*Original Message[- ]*|[- ]*Forwarded message[- ]*)/i)[0] ?? "";
}

export function currentMessageText(message: InboxMessage): string {
  return `${message.subject}\n${currentMessageBody(message)}`.replace(/\s+/g, " ");
}

export type ClosureReason = "client-pulled" | "scope-removed" | "archived-inactive" | "filled";

function closureReason(text: string): ClosureReason | undefined {
  if (/\brole (?:you applied for )?has been removed\b/i.test(text)) return "scope-removed";
  if (/\b(?:archived due to (?:a )?lack of activity|no client activity)\b/i.test(text)) return "archived-inactive";
  if (/\b(?:(?:position|role) has been filled|member was hired to this client)\b/i.test(text)) return "filled";
  if (/\b(?:role|position|job|mission)(?: [^.!?]{1,90})? is (?:unfortunately )?no longer available\b/i.test(text) ||
      /\b(?:we (?:have )?closed the (?:position|role)|(?:position|role) has been closed|search is on pause|put a pause on this role)\b/i.test(text)) {
    return "client-pulled";
  }
}

export function classifyInboxMessage(message: InboxMessage): InboxClassification {
  const text = currentMessageText(message);
  if (/@(?:gmail|googlemail)\.com(?=[>\s,]|$)/i.test(message.sender) && CV_REQUEST.test(text)) {
    return { kind: "pitch-or-scam", action: null };
  }
  const reason = closureReason(text);
  if (reason) return { kind: "closed", reason, action: null };
  if (/\b(?:not|unable to|won't|will not) (?:be (?:able to )?)?(?:move|moving|proceed|proceeding|advance|advancing) forward\b|\b(?:decided|chosen) to (?:pursue|move forward with) other candidates\b|\byour application (?:was|has been|is) (?:unsuccessful|declined|rejected)\b/i.test(text)) {
    return { kind: "decline", action: null };
  }
  for (const [pattern, action] of ACTIONS) {
    if (pattern.test(text)) return { kind: "waiting-on-me", action };
  }
  if (isInboxConfirmation(text)) {
    return { kind: "confirmation", action: null };
  }
  return { kind: "pitch-or-scam", action: null };
}
