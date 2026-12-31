/**
 * Takes one event from Cardea (PANT-4785): checks it, finds what it is
 * about, records it once, and applies it or asks about it once. Contract:
 * docs/cardea-events.md. Nothing here sends anything.
 */
import type { DatabaseSync } from "node:sqlite";
import { CONSUMER_EMAIL_DOMAINS } from "../forensics/counterparty-vet.js";
import { classifyInboxMessage, type InboxMessage } from "../inbox/classify.js";
import { guessRoundType, inviteFromMail, parseCalendarInvite, type ParsedInvite } from "../inbox/interview-invite.js";
import { classifyMailOutcome, isAtsMailDomain, isBulkMail, senderDomain } from "../inbox/outcomes.js";
import { listIssues, persistIssue, resolveIssue } from "../notify/issues.js";
import {
  closeCardeaQuestion, findCardeaEvent, getCardeaQuestion, insertCardeaEvent, insertCardeaQuestion, listCardeaConversation, listCardeaEvents,
  listCardeaQuestions, settleCardeaEvent, type CardeaQuestion, type CardeaTarget, type StoredCardeaEvent,
} from "../store/cardea-events.js";
import { getDb, withTransaction } from "../store/db.js";
import { recordScamIncident } from "../store/market-forensics.js";
import { sanitizeDeepLink } from "../store/unified-inbox.js";
import { applyCardeaEvent, evidenceOf, factsOf, type CardeaFacts } from "./apply.js";
import { applicationContext, type CardeaSettings } from "./context.js";
import {
  CARDEA_CONTRACT_VERSION, CARDEA_MAX_TEXT, cardeaEventSchema, carriesSignInCode, contractProblems,
  isOutreachEvent, type CardeaAnswer, type CardeaBookingEvent, type CardeaConversationEvent, type CardeaEvent, type CardeaMessageEvent,
} from "./contract.js";
import { receiveOutreachOutcome } from "./outreach-outcome.js";
import { matchCardeaEvent, restsOnLinkAlone, targetFromRef, type MatchClues } from "./match.js";
import { answeredThreadIsTheirs, conversationKeysOf, reportOf } from "./report.js";
import { considerCardeaEvent } from "../urgent/decide.js";
import type { UrgentSettings } from "../urgent/settings.js";

const DAY = 86_400_000;
const SUBJECT_MAX = 250;
const SUMMARY_MAX = 4_000;

interface Options { db?: DatabaseSync; now?: string; /** The owner's urgent-text settings (PANT-4904); omitted => no decision is logged. */ urgent?: UrgentSettings }

const isMessage = (e: CardeaEvent): e is CardeaMessageEvent => "message" in e;
const isBooking = (e: CardeaEvent): e is CardeaBookingEvent => "booking" in e;
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function mailOf(event: CardeaMessageEvent, account: string): InboxMessage {
  const { message, person } = event;
  const address = person.address ?? "";
  return {
    id: message.id, threadId: event.thread?.id ?? `cardea:${message.id}`, receivedAt: Date.parse(event.occurredAt),
    sender: person.name && address ? `${person.name} <${address}>` : address || person.name || "",
    subject: message.subject ?? "", body: message.text.slice(0, CARDEA_MAX_TEXT),
    to: (message.to ?? [account]).join(", "), ...(message.cc?.length ? { cc: message.cc.join(", ") } : {}),
    ...(event.type === "message.sent" ? { sent: true } : {}), ...(message.listMail === true ? { mailingList: true } : {}),
  };
}

function bookingInvite(event: CardeaBookingEvent): ParsedInvite {
  const { booking, account } = event;
  const own = account.toLowerCase();
  return {
    uid: booking.calendarUid ?? null, summary: booking.title, startsAt: booking.startsAt, endsAt: booking.endsAt ?? null, timeZone: booking.timeZone,
    people: booking.people.filter((p) => p.email?.toLowerCase() !== own && (p.name || p.email)).map((p) => ({ ...p, ...(p.email ? { email: p.email.toLowerCase() } : {}) })),
    link: booking.link ?? null, location: booking.location ?? null, cancelled: event.type === "booking.cancelled", type: guessRoundType(booking.title),
  };
}

/** What is kept, and the clues to match with. The clues hold the text; what is kept does not. */
function read(event: CardeaConversationEvent): { facts: CardeaFacts; clues: MatchClues } {
  const invite = isBooking(event) ? bookingInvite(event) : undefined;
  let person = event.person;
  if (!person && invite?.people.length === 1) person = { name: invite.people[0]!.name, address: invite.people[0]!.email };
  const bookingId = isBooking(event) ? event.booking.id : "call" in event ? event.call.bookingId : undefined;
  const threadId = event.thread?.id;
  const { keys, personKey } = conversationKeysOf({ channel: event.channel, account: event.account, threadId, bookingId, person });
  const clues: MatchClues = { account: event.account, channel: event.channel, conversationKeys: keys, personKey, threadId, person, about: event.about };
  const facts: CardeaFacts = { who: cut(person?.name ?? person?.address ?? person?.profileUrl ?? "someone", 200) };
  if (isMessage(event)) {
    const mail = mailOf(event, event.account);
    clues.message = mail;
    if (event.message.calendar) clues.invites = true;
    clues.links = event.message.links?.map((l) => l.url);
    if (mail.subject.trim()) facts.subject = cut(mail.subject.trim(), SUBJECT_MAX);
    const outcome = event.type === "message.sent" ? "other" : classifyMailOutcome(mail);
    const classification = outcome === "closed" ? classifyInboxMessage(mail) : undefined;
    const calendar = event.type === "message.received" && event.message.calendar ? parseCalendarInvite(event.message.calendar, { exclude: [event.account] }) : undefined;
    const wrote = event.thread?.messages?.filter((m) => m.fromOperator).map((m) => m.at).sort().at(-1);
    facts.message = {
      outcome, bulk: event.type === "message.received" && isBulkMail(mail), threadUid: `mail-thread:${mail.threadId}`,
      ...(classification?.kind === "closed" ? { closureReason: classification.reason } : {}),
      ...(event.message.receivedAtUncertain ? { timeUncertain: true } : {}),
      ...(wrote ? { operatorWroteAt: wrote } : {}),
      ...(calendar ? { invite: calendar } : outcome === "interview" ? { invite: inviteFromMail(mail) } : {}),
    };
  } else if (isBooking(event)) {
    facts.subject = cut(event.booking.title, SUBJECT_MAX);
    facts.booking = { id: event.booking.id, ...(event.booking.calendarUid ? { calendarUid: event.booking.calendarUid } : {}), invite: invite! };
    clues.attendees = invite!.people;
    clues.message = titleAsMail(event, event.booking.title, person?.address);
  } else if ("call" in event) {
    const { bookingId: booked, calendarUid, startedAt, endedAt, summary, purpose, nextStep } = event.call;
    facts.call = { ...(booked ? { bookingId: booked } : {}), ...(calendarUid ? { calendarUid } : {}), startedAt, ...(endedAt ? { endedAt } : {}), summary: cut(summary, SUMMARY_MAX), purpose, roundType: guessRoundType(summary), ...(nextStep ? { nextStep } : {}) };
  } else {
    const domain = person?.address ? senderDomain(person.address) : undefined;
    facts.judgement = { ...event.judgement, ...(domain && !CONSUMER_EMAIL_DOMAINS.has(domain) && !isAtsMailDomain(domain) ? { domain } : {}) };
  }
  return { facts, clues };
}

/** A booking's title says what a subject would: "Interview: Engineer at Acme". */
function titleAsMail(event: CardeaEvent, title: string, address: string | undefined): InboxMessage {
  return { id: event.eventId, threadId: event.eventId, receivedAt: Date.parse(event.occurredAt), sender: address ?? "", subject: title, body: "" };
}

function answerFor(event: StoredCardeaEvent, receipt: "taken" | "already-had", changes: string[], settings: CardeaSettings, opts: { db: DatabaseSync; now: string }): CardeaAnswer {
  const match = reportOf(event, opts.db);
  const application = match.gigKey ? applicationContext(match.gigKey, settings, opts) : undefined;
  return {
    contractVersion: CARDEA_CONTRACT_VERSION, eventId: event.eventId, receipt, match, threadIsTheirs: answeredThreadIsTheirs(match, factsOf(event).unsure), changes,
    ...(event.status === "waiting" && event.questionId !== null ? { questionId: event.questionId } : {}),
    ...(application ? { application } : {}),
  };
}

function refused(eventId: string, reason: string): CardeaAnswer {
  return { contractVersion: CARDEA_CONTRACT_VERSION, eventId, receipt: "refused", reason, match: { status: "none" }, threadIsTheirs: "not-sure", changes: [] };
}

/** A booking event older than one already applied for that booking: it is kept, and changes nothing. */
function outdated(event: { type: string; occurredAt: string }, bookingKey: string | undefined, db: DatabaseSync, exceptId?: number): boolean {
  return event.type.startsWith("booking.") && bookingKey !== undefined
    && listCardeaConversation([bookingKey], { db }).some((e) => e.id !== exceptId && e.status === "applied" && e.gigKey !== undefined && e.type.startsWith("booking.") && e.occurredAt > event.occurredAt);
}

/** Applies every event that waited on the question, oldest first. */
function settleWaiting(question: CardeaQuestion, target: CardeaTarget | "none", by: string, opts: { db: DatabaseSync; now: string }): string[] {
  const changes: string[] = [];
  for (const event of listCardeaEvents({ questionId: question.id }, opts)) {
    if (event.status !== "waiting") continue;
    if (target === "none") {
      settleCardeaEvent(event.id, { status: "unmatched", matchedBy: by }, opts);
      continue;
    }
    const { gigKey, personId = event.personId, companyId = event.companyId } = target;
    const about = { gigKey, personId, companyId };
    const booking = factsOf(event).booking;
    const old = outdated(event, booking && `b:${event.account}:${booking.id}`, opts.db, event.id);
    settleCardeaEvent(event.id, { ...about, status: old ? "stale" : "applied", matchedBy: by }, opts);
    if (!old) changes.push(...applyCardeaEvent({ ...event, ...about, status: "applied" }, opts));
  }
  return changes;
}

const issueKey = (questionId: number) => `cardea-question:${questionId}`;

function closeIssue(questionId: number, opts: { db: DatabaseSync; now: string }): void {
  for (const issue of listIssues({ open: true }, { db: opts.db })) if (issue.dedupeKey === issueKey(questionId)) resolveIssue(issue.id, { db: opts.db });
}

export function receiveCardeaEvent(input: unknown, settings: CardeaSettings, options: Options = {}): CardeaAnswer {
  const opts = { db: options.db ?? getDb(), now: options.now ?? new Date().toISOString() };
  const { db, now } = opts;
  const parsed = cardeaEventSchema.safeParse(input);
  if (!parsed.success) {
    const eventId = (input as { eventId?: unknown } | null)?.eventId;
    return refused(typeof eventId === "string" ? eventId.slice(0, 500) : "", contractProblems(parsed.error));
  }
  const event = parsed.data;
  if (Date.parse(event.occurredAt) > Date.parse(now) + DAY) return refused(event.eventId, "occurredAt: is more than a day in the future");
  if (isOutreachEvent(event)) {
    // LinkedIn outcomes (PANT-4901) name GigRadar's own ids: nothing to match, nothing to ask.
    const outcome = withTransaction(db, () => receiveOutreachOutcome(event, opts));
    if ("refused" in outcome) return refused(event.eventId, outcome.refused);
    if (outcome.taken && options.urgent) {
      try {
        considerCardeaEvent(event, outcome.stored, options.urgent, opts); // logged as not urgent
      } catch (e) {
        console.error("gigradar urgent: deciding on a Cardea event failed:", e instanceof Error ? e.message : "unknown error");
      }
    }
    return answerFor(outcome.stored, outcome.taken ? "taken" : "already-had", outcome.changes, settings, opts);
  }
  const messageRef = isMessage(event) ? JSON.stringify([event.channel, event.account.toLowerCase(), event.message.id]) : null;
  if (isMessage(event) && carriesSignInCode(event.message.subject, event.message.text)) {
    return refused(event.eventId, "message.text: carries a sign-in code; those are never handed over and nothing of it was kept");
  }

  let asked: CardeaQuestion | undefined;
  const answered: number[] = [];
  let changes: string[] = [];
  let taken = true;
  const stored = withTransaction(db, (): StoredCardeaEvent => {
    const had = findCardeaEvent({ eventId: event.eventId, messageRef }, { db });
    if (had) {
      taken = false;
      return had;
    }
    const { facts, clues } = read(event);
    const judged = event.type === "sender.judged";
    const match = matchCardeaEvent(clues, { db, strictOnly: judged });
    const { gigKey, personId, companyId } = match;
    const [first, second] = clues.conversationKeys;
    const conversationKey = first ?? clues.personKey ?? `e:${event.eventId}`;
    const keys = clues.conversationKeys.length ? clues.conversationKeys : clues.personKey ? [clues.personKey] : [];
    const waitingOn = new Set(listCardeaConversation(keys, { db }).filter((e) => e.status === "waiting").map((e) => e.questionId));
    // More than one when this event ties together conversations that were asked about apart.
    const questions = judged || (match.status === "none" && match.final) ? []
      : listCardeaQuestions({ open: true }, { db }).filter((q) => keys.includes(q.conversationKey) || waitingOn.has(q.id));
    let question: CardeaQuestion | undefined = questions[0];
    if (match.status === "none" && match.unsure) facts.unsure = true;

    // A match that rests on a stranger's link settles nothing: it waits on the open question too.
    if (question && match.status === "matched" && gigKey && !restsOnLinkAlone(match.by)) {
      // This event names the job the earlier ones could not.
      const target = { gigKey, personId, companyId };
      for (const q of questions) {
        closeCardeaQuestion(q.id, target, now, { db });
        changes.push(...settleWaiting(q, target, `later event: ${match.by}`, opts));
        answered.push(q.id);
      }
      question = undefined;
    } else if (!question && match.status === "could-be") {
      question = asked = insertCardeaQuestion({
        conversationKey, candidates: match.candidates, askedAt: now,
        subject: cut(`${WHAT[event.type]} ${facts.who}${facts.subject ? `: ${facts.subject}` : ""}`, 300),
      }, { db });
    }
    const old = outdated(event, isBooking(event) ? first : undefined, db);
    const status = question ? "waiting" : match.status !== "matched" ? "unmatched" : old ? "stale" : "applied";
    const row = insertCardeaEvent({
      eventId: event.eventId, messageRef, type: event.type, account: event.account, channel: event.channel, conversationKey, otherKey: second ?? null,
      personKey: clues.personKey, occurredAt: event.occurredAt, receivedAt: now, status, matchedBy: match.status === "matched" ? match.by : null,
      questionId: question?.id ?? null, sourceUrl: sanitizeDeepLink(event.sourceUrl) ?? null, facts,
      ...(status === "unmatched" ? {} : { gigKey: question ? undefined : gigKey, personId, companyId }),
    }, { db });
    if (status === "applied") changes.push(...applyCardeaEvent(row, opts));
    if (facts.judgement?.verdict === "scam") {
      reportScam(row, facts, opts);
      changes.push("scam report");
    }
    return row;
  });
  changes = [...new Set(changes)];

  // Issues raise a desktop notice, so they wait until the event is safely on file.
  if (asked) {
    persistIssue({
      dedupeKey: issueKey(asked.id), severity: "warning", source: "cardea", title: "Which job is this about?",
      message: `${asked.subject}. It could be one of ${asked.candidates.length}. Answer on the Issues page.`, context: { kind: "cardea-question", questionId: asked.id },
    }, opts);
  }
  for (const id of answered) closeIssue(id, opts);
  if (taken && factsOf(stored).judgement?.verdict === "scam") {
    persistIssue({
      dedupeKey: `cardea-scam:${stored.eventId}`, severity: "warning", source: "cardea", title: "Cardea judged a sender as a scam",
      message: `${factsOf(stored).who}. Nothing was blocked; check it before you answer them.`, context: { kind: "cardea-scam" },
    }, opts);
  }
  // Whether this deserves a text (PANT-4904): decided and logged here, sent later by src/lib/urgent/deliver.ts.
  if (taken && options.urgent) {
    try {
      considerCardeaEvent(event, stored, options.urgent, opts);
    } catch (e) {
      console.error("gigradar urgent: deciding on a Cardea event failed:", e instanceof Error ? e.message : "unknown error");
    }
  }
  return answerFor(stored, taken ? "taken" : "already-had", changes, settings, opts);
}

const WHAT: Record<CardeaEvent["type"], string> = {
  "message.received": "Message from", "message.sent": "Message to", "booking.made": "Booking with", "booking.moved": "Moved booking with",
  "booking.cancelled": "Cancelled booking with", "call.completed": "Call with", "sender.judged": "Judged sender",
  "linkedin.accepted": "Accepted your request:", "linkedin.replied": "Answered on LinkedIn:",
};

/** Kept as unverified: one assistant's judgement is a report, not proof, and never blocks a company by itself. */
function reportScam(event: StoredCardeaEvent, facts: CardeaFacts, { db, now }: { db: DatabaseSync; now: string }): void {
  const { domain, reason } = facts.judgement!;
  recordScamIncident({
    id: `cardea:${event.eventId}`, occurredAt: event.occurredAt, category: "impersonation", entityName: domain ?? facts.who, senderDomain: domain ?? null,
    gigKey: event.gigKey ?? null, summary: `Cardea judged this sender as a scam${reason ? `: ${reason}` : "."}`, url: /^https?:/.test(evidenceOf(event)) ? evidenceOf(event) : null,
    sourceChannel: event.channel === "linkedin" ? "linkedin" : /mail/.test(event.channel) ? "email" : "manual", verified: false,
  }, { db, now });
}

export interface AnsweredQuestion { question: CardeaQuestion; changes: string[]; alreadyAnswered: boolean }

/** The owner's answer: one of the choices, another job on file (`gig:<key>`), or "none". Applies to everything that waited on it. */
export function answerCardeaQuestion(id: number, ref: string, options: Options = {}): AnsweredQuestion {
  const opts = { db: options.db ?? getDb(), now: options.now ?? new Date().toISOString() };
  const { db } = opts;
  const result = withTransaction(db, (): AnsweredQuestion => {
    const question = getCardeaQuestion(id, { db });
    if (!question) throw new Error(`No question with id ${id}.`);
    const target = ref === "none" ? "none" as const : targetFromRef(ref, db);
    if (question.answer) {
      const same = target === "none" ? question.answer === "none"
        : target.gigKey ? question.gigKey === target.gigKey : question.gigKey === undefined && question.personId === target.personId && question.companyId === target.companyId;
      if (!same) throw new Error("This question was already answered differently.");
      return { question, changes: [], alreadyAnswered: true };
    }
    closeCardeaQuestion(id, target, opts.now, { db });
    const changes = settleWaiting(question, target, "answered", opts);
    return { question: getCardeaQuestion(id, { db })!, changes: [...new Set(changes)], alreadyAnswered: false };
  });
  closeIssue(id, opts);
  return result;
}
