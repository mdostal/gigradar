// Which mail is only an automatic "application received" receipt (#295).
// Such a message can be filed under a label and taken out of the inbox;
// everything else stays where the applicant will see it.
//
// The bar is deliberately high, because the cost of a mistake is one-sided:
// a receipt left in the inbox costs a glance, a request filed away can cost
// the job. A message is a receipt only when every reader of mail gigradar
// has agrees it is a confirmation AND nothing in it asks for, schedules,
// declines or sets a date for anything. Any doubt reads as "not a receipt".
import { extractAssessment } from "../assessments/briefing.js";
import { classifyInboxMessage, currentMessageBody, currentMessageText, type InboxMessage } from "./classify.js";
import { extractDeadlines } from "./deadlines.js";
import { classifyMailOutcome, senderDomain } from "./outcomes.js";

/** Why a message is not a receipt; empty for a receipt. */
export type ReceiptDoubt =
  | "not-a-confirmation" | "asks-for-something" | "decision" | "next-stage" | "date-or-deadline"
  | "question" | "calendar-invite" | "reply-in-a-thread" | "not-automatic" | "too-long";

export interface ReceiptVerdict {
  receipt: boolean;
  doubts: ReceiptDoubt[];
}

/** A receipt is a short notice; a longer message has room for something these patterns do not know. */
const MAX_RECEIPT_CHARS = 4000;

const REQUEST = new RegExp([
  String.raw`\b(?:please|kindly|you (?:must|need to|will need to|should|are required to)|be sure to|make sure (?:to|you)|don'?t forget to|remember to)\s+(?:also\s+|now\s+)?` +
    String.raw`(?:reply|respond|complete|finish|submit|schedule|book|confirm|verify|provide|send|upload|fill|click|log ?in|sign|review|select|choose|let us know|update|attach|answer|take|tell|share|pick|resubmit|re-?apply|call)\b`,
  String.raw`\baction (?:is )?(?:required|needed)\b`,
  String.raw`\b(?:incomplete|unfinished|missing)\b`,
  String.raw`\b(?:verify|confirm|validate) your (?:e-?mail|address|identity|account|phone)\b`,
  String.raw`\b(?:to|in order to) (?:complete|finish|continue|finalize|finalise) your application\b`,
  String.raw`\bwe (?:still )?need\b`,
].join("|"), "i");

const DECISION = /\b(?:unfortunately|regret|not (?:be(?:en)? )?(?:moving|proceeding|advancing|selected|successful)|other candidates|unsuccessful|declined|rejected|position (?:has been|was|is) (?:filled|closed|cancelled|canceled)|no longer (?:hiring|available|under consideration|being considered)|pleased to|delighted to|congratulations|offer)\b/i;

const NEXT_STAGE = /\b(?:interview|assessment|coding (?:test|challenge|exercise)|take-?home|challenge|quiz|questionnaire|screening|screen call|phone screen|technical test|case study|schedul\w*|availability|calendar|time slot|onboarding|background check|references?)\b/i;

const DATE = /\b(?:deadline|due (?:by|on|date)|expires?|expiring|no later than|within (?:the next )?\d+\s*(?:hours?|days?|business days?|weeks?)\b(?! of)|by (?:end of|eod|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i;

const AUTOMATIC_SENDER = /^(?:no-?reply|do-?not-?reply|donotreply|notifications?|notify|mailer|mailer-daemon|auto(?:mated|-?reply|-?confirm)?|system|careers?|jobs?|recruit(?:ing|ment)?|talent|talentacquisition|hiring|apply|applications?|candidates?|ats|hr|workday|greenhouse|lever|ashby|smartrecruiters|icims|taleo|jobvite|bamboohr|workable)(?:[-+._][\w.+-]*)?$/i;
const AUTOMATIC_TEXT = /\b(?:do not reply|don'?t reply|not monitored|unmonitored|automated (?:message|e-?mail|response|reply|notification|confirmation)|automatically generated|auto-?generated|this is an automatic)\b/i;

function isAutomatic(message: InboxMessage, text: string): boolean {
  if (!senderDomain(message.sender)) return false;
  const address = message.sender.trim().match(/<([^<>]+)>$/)?.[1] ?? message.sender.trim();
  const local = address.slice(0, address.lastIndexOf("@"));
  return AUTOMATIC_SENDER.test(local) || AUTOMATIC_TEXT.test(text);
}

/**
 * Decides whether a message is, with high confidence, nothing but an
 * automatic receipt for an application. Pure: it reads the message and
 * nothing else. It does not match the message to an application; filing
 * needs that as well (`src/lib/inbox/receipt-filing.ts`).
 */
export function classifyReceipt(message: InboxMessage): ReceiptVerdict {
  const doubts = new Set<ReceiptDoubt>();
  if (message.sent) return { receipt: false, doubts: ["not-a-confirmation"] };
  const text = currentMessageText(message);

  if (classifyMailOutcome(message) !== "confirmation") doubts.add("not-a-confirmation");
  const kind = classifyInboxMessage(message).kind;
  if (kind === "waiting-on-me") doubts.add("asks-for-something");
  else if (kind === "decline" || kind === "closed") doubts.add("decision");
  else if (kind !== "confirmation") doubts.add("not-a-confirmation");

  if (REQUEST.test(text)) doubts.add("asks-for-something");
  if (DECISION.test(text)) doubts.add("decision");
  if (NEXT_STAGE.test(text)) doubts.add("next-stage");
  const domain = senderDomain(message.sender);
  if (extractAssessment(text, { relativeTo: message.receivedAt, domains: [...(message.assessmentDomains ?? []), ...(domain ? [domain] : [])] })) {
    doubts.add("next-stage");
  }
  if (DATE.test(text) || extractDeadlines(text, message.receivedAt).length > 0) doubts.add("date-or-deadline");
  if (text.includes("?")) doubts.add("question");
  if (message.calendar) doubts.add("calendar-invite");
  // A quoted reply or a "Re:" is a conversation, and a conversation has a person in it.
  if (/^\s*(?:re|fw|fwd)\s*:/i.test(message.subject) || currentMessageBody(message).length !== message.body.length) doubts.add("reply-in-a-thread");
  if (!isAutomatic(message, text)) doubts.add("not-automatic");
  if (currentMessageBody(message).length > MAX_RECEIPT_CHARS) doubts.add("too-long");

  return { receipt: doubts.size === 0, doubts: [...doubts] };
}
