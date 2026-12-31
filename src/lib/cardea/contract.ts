/**
 * What Cardea may send and what it gets back (PANT-4785). This is the code
 * half of docs/cardea-events.md: change both together. Cardea (the assistant
 * that owns mail, messages, calendars and calls) shares no database with
 * gigradar; these shapes are the whole connection.
 */
import { z } from "zod";
import { isValidTimeZone } from "../apply/zoned-time.js";

/** Same major version = compatible. New optional fields and new event types raise the minor. */
export const CARDEA_CONTRACT_VERSION = "1.1";
export const CARDEA_MAX_BODY_BYTES = 1_048_576;
/** Longer text is cut (and marked), not refused. */
export const CARDEA_MAX_TEXT = 200_000;

const short = (max: number) => z.string().trim().min(1).max(max);
const id = short(500);
const instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
const link = z.string().trim().max(4_000).regex(/^https?:\/\//i, "must be an http(s) link");

const person = z.object({
  name: short(200).optional(),
  address: short(320).optional(),
  profileUrl: link.optional(),
  employer: short(200).optional(),
});

const thread = z.object({
  id: id.optional(),
  messages: z.array(z.object({
    id: id.optional(),
    at: instant,
    fromOperator: z.boolean(),
    text: z.string().optional(),
  })).max(10).optional(),
});

const about = z.object({
  gigKey: id.optional(),
  listingUrl: link.optional(),
  company: short(200).optional(),
  title: short(300).optional(),
});

const envelope = {
  contractVersion: z.string().regex(/^1(?:\.\d+)?$/, `must be a 1.x version (this side speaks ${CARDEA_CONTRACT_VERSION})`),
  eventId: id,
  occurredAt: instant,
  account: id,
  channel: short(40).transform((value) => value.toLowerCase()),
  sourceUrl: z.string().trim().max(4_000).optional(),
  thread: thread.optional(),
  about: about.optional(),
};

const otherSide = person.refine((p) => p.name || p.address || p.profileUrl, "needs a name, an address or a profile link");

const message = z.object({
  id,
  idMadeUp: z.boolean().optional(),
  receivedAtUncertain: z.boolean().optional(),
  subject: z.string().max(2_000).optional(),
  text: z.string(),
  textFromHtml: z.boolean().optional(),
  textCut: z.boolean().optional(),
  links: z.array(z.object({ label: z.string().max(2_000).optional(), url: z.string().max(4_000) })).max(500).optional(),
  to: z.array(z.string().max(320)).max(200).optional(),
  cc: z.array(z.string().max(320)).max(200).optional(),
  calendar: z.string().max(CARDEA_MAX_TEXT).optional(),
  listMail: z.union([z.boolean(), z.literal("unknown")]).default("unknown"),
  attachments: z.array(z.object({ name: z.string().max(500), type: z.string().max(200), size: z.number().nonnegative() })).max(100).optional(),
});

const booking = z.object({
  id,
  calendarUid: id.optional(),
  title: short(500),
  startsAt: instant,
  endsAt: instant.optional(),
  timeZone: z.string().refine(isValidTimeZone, "must be an IANA time zone such as \"America/Chicago\""),
  people: z.array(z.object({ name: short(200).optional(), email: short(320).optional() })).max(50).default([]),
  link: link.optional(),
  location: short(500).optional(),
});

const call = z.object({
  id,
  bookingId: id.optional(),
  calendarUid: id.optional(),
  startedAt: instant,
  endedAt: instant.optional(),
  summary: short(20_000),
  purpose: z.enum(["interview", "screen", "other"]).default("other"),
  nextStep: z.object({ text: short(500), by: z.enum(["operator", "them"]).optional(), dueAt: instant.optional() }).optional(),
});

const judgement = z.object({ verdict: z.enum(["vendor", "spam", "scam"]), reason: short(1_000).optional() });

/**
 * What came of a LinkedIn outreach GigRadar drafted and Cardea sent (PANT-4901).
 * It names GigRadar's own ids: `draftId` is the warm lead (the approved message
 * for one person about one job), `personId` the person. Nothing else rides
 * along: no thread, no person and no text of an answer, which stays in Cardea
 * behind `sourceUrl`. Any other field is refused.
 */
const gigradarId = z.number().int().positive();
const outreach = z.strictObject({ draftId: gigradarId.optional(), personId: gigradarId.optional() })
  .refine((o) => o.draftId !== undefined || o.personId !== undefined, "needs GigRadar's draftId or personId");
const outreachEnvelope = {
  contractVersion: envelope.contractVersion,
  eventId: id,
  occurredAt: instant,
  account: id,
  channel: envelope.channel.pipe(z.literal("linkedin")),
  sourceUrl: envelope.sourceUrl,
  outreach,
};

export const cardeaEventSchema = z.discriminatedUnion("type", [
  z.object({ ...envelope, type: z.literal("message.received"), person: otherSide, message }),
  z.object({ ...envelope, type: z.literal("message.sent"), person: otherSide, message }),
  z.object({ ...envelope, type: z.literal("booking.made"), person: person.optional(), booking }),
  z.object({ ...envelope, type: z.literal("booking.moved"), person: person.optional(), booking }),
  z.object({ ...envelope, type: z.literal("booking.cancelled"), person: person.optional(), booking }),
  z.object({ ...envelope, type: z.literal("call.completed"), person: person.optional(), call }),
  z.object({ ...envelope, type: z.literal("sender.judged"), person: otherSide, judgement }),
  z.strictObject({ ...outreachEnvelope, type: z.literal("linkedin.accepted") }),
  z.strictObject({ ...outreachEnvelope, type: z.literal("linkedin.replied") }),
]);
export type CardeaEvent = z.output<typeof cardeaEventSchema>;
export type CardeaEventInput = z.input<typeof cardeaEventSchema>;
export type CardeaMessageEvent = Extract<CardeaEvent, { message: unknown }>;
export type CardeaBookingEvent = Extract<CardeaEvent, { booking: unknown }>;
export type CardeaCallEvent = Extract<CardeaEvent, { call: unknown }>;
/** `linkedin.accepted` and `linkedin.replied`: they name GigRadar's ids and carry no conversation. */
export type CardeaOutreachEvent = Extract<CardeaEvent, { outreach: unknown }>;
/** Every event that comes with a conversation: a message, a booking, a call or a judgement. */
export type CardeaConversationEvent = Exclude<CardeaEvent, CardeaOutreachEvent>;
export const isOutreachEvent = (e: CardeaEvent): e is CardeaOutreachEvent => "outreach" in e;

/** What Cardea asks before it answers someone. Name the job, an event sent before, or the thread and person. */
export const cardeaContextRequestSchema = z.object({
  contractVersion: envelope.contractVersion,
  gigKey: id.optional(),
  eventId: id.optional(),
  account: id.optional(),
  channel: envelope.channel.optional(),
  threadId: id.optional(),
  person: person.optional(),
}).refine((r) => r.gigKey || r.eventId || (r.threadId && r.account && r.channel) || r.person, "name a gigKey, an eventId, a threadId with its account and channel, or a person");
export type CardeaContextRequest = z.output<typeof cardeaContextRequestSchema>;

export interface CardeaMatchReport {
  status: "matched" | "could-be" | "none";
  gigKey?: string;
  personId?: number;
  companyId?: number;
  /** Set with "could-be": each with the reason it is on the list. */
  candidates?: { ref: string; label: string; reason: string }[];
}

export interface CardeaPayRule { id: string; label?: string }

export interface CardeaApplicationContext {
  gigKey: string;
  title: string;
  company: string | null;
  listingUrl: string;
  stage: string | null;
  submittedAt: string | null;
  rounds: { type: string; startsAt: string | null; timeZone: string | null; outcome: string | null }[];
  history: { at: string; what: string; source?: string }[];
  nextStep: { action: "reply" | "wait" | "prepare" | "none"; text: string; at: string | null };
  /** What was agreed on the last call, when Cardea reported one. */
  agreedNext: { text: string; at: string; dueAt: string | null } | null;
  /** The owner's pay rules by reference. Never a figure: a figure comes from the owner. */
  payRules: CardeaPayRule[];
  /** Pay as the listing states it in public, when it does. */
  postedPay: string | null;
  mustNotSay: string[];
}

export interface CardeaAnswer {
  contractVersion: string;
  eventId: string;
  receipt: "taken" | "already-had" | "refused";
  /** Set when refused. Never quotes the message. */
  reason?: string;
  match: CardeaMatchReport;
  /** Whether the thread belongs to the job search. "not-sure" leaves it with the assistant and the operator. */
  threadIsTheirs: "yes" | "no" | "not-sure";
  /** What this event changed here, in words. */
  changes: string[];
  questionId?: number;
  application?: CardeaApplicationContext;
}

export interface CardeaContextAnswer {
  contractVersion: string;
  match: CardeaMatchReport;
  threadIsTheirs: CardeaAnswer["threadIsTheirs"];
  application?: CardeaApplicationContext;
  /** Rules that hold even when no job was found. */
  mustNotSay: string[];
}

/** "message.text: expected string" for the first few problems. Field paths and rules only, never a value. */
export function contractProblems(error: z.ZodError): string {
  return error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "event"}: ${issue.message}`).join("; ");
}

// Not "passcode" or "access code" alone: every video call invite has one, and it opens a meeting, not an account.
const CODE_WORDS = /\b(?:(?:verification|security|log-?in|sign[- ]?in|sign-?on|one[- ]time|authentication|two[- ]factor|2fa)\s+(?:pass)?(?:code|pin|password)(?!\s+(?:review|audit|scan|analy))|otp|code to (?:sign|log) in)\b/gi;
const CODE_NEARBY = /(?<![\p{L}\p{N}$€£.,/#-])(?:(?!(?:19|20)\d\d(?!\d))\d{4,8}|\d{3}[ -]\d{3}|(?=[A-Z0-9-]*\d)[A-Z0-9]{3,5}-?[A-Z0-9]{3,5})(?![\p{L}\p{N}/%-]|[.,]\d)/u;

/**
 * Whether a message carries a sign-in code. Those must never be handed over;
 * if one is, it is refused and nothing of it is kept.
 */
export function carriesSignInCode(subject: string | undefined, text: string): boolean {
  const all = `${subject ?? ""}\n${text}`;
  for (const match of all.matchAll(CODE_WORDS)) {
    const around = all.slice(Math.max(0, match.index - 80), match.index + match[0].length + 160);
    if (CODE_NEARBY.test(around)) return true;
  }
  return false;
}
