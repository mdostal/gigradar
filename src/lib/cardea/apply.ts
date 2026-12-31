/**
 * What an event from Cardea changes once it is known what it is about
 * (PANT-4785): the contact history, the application's stage, its interview
 * rounds and its message state. Runs inside the caller's transaction, right
 * away for a sure match or later when a question is answered, so it reads
 * only the stored event. It records; it never sends.
 */
import type { DatabaseSync } from "node:sqlite";
import { addRound, ingestInvite, updateRound } from "../apply/interview-rounds.js";
import type { ClosureReason } from "../inbox/classify.js";
import type { ParsedInvite } from "../inbox/interview-invite.js";
import type { MailOutcomeClassification } from "../inbox/outcomes.js";
import { reconcileCalendarInviteSync } from "../scheduling/calendar-placeholders.js";
import type { ApplicationStage } from "../store/application-stages.js";
import { listApplicationLedger, setApplicationStage, setApplicationThread } from "../store/applications.js";
import { listCardeaConversation, listCardeaEvents, type StoredCardeaEvent } from "../store/cardea-events.js";
import { getGig, setOutcome, setStatus } from "../store/gigs.js";
import { findInterviewRoundByUid, listInterviewRounds, updateInterviewRound, type StoredInterviewRound } from "../store/interview-rounds.js";
import { recordInteraction, type InteractionOutcome } from "../store/people.js";

/** What is kept of an event. Never a message's text. */
export interface CardeaFacts {
  /** The other side, as shown to the owner. */
  who: string;
  subject?: string;
  /** Set when nothing matched but the sender's company is one applied to. */
  unsure?: boolean;
  message?: {
    outcome: MailOutcomeClassification;
    closureReason?: ClosureReason;
    bulk: boolean;
    /** The time is a guess, so it moves nothing. */
    timeUncertain?: boolean;
    /** The operator's newest message in the thread that came along. */
    operatorWroteAt?: string;
    invite?: ParsedInvite;
    /** `mail-thread:<id>`, so a later calendar invite finds the round this message opened. */
    threadUid: string;
  };
  booking?: { id: string; calendarUid?: string; invite: ParsedInvite };
  call?: { bookingId?: string; calendarUid?: string; startedAt: string; endedAt?: string; summary: string; purpose: "interview" | "screen" | "other"; roundType: ParsedInvite["type"]; nextStep?: { text: string; by?: "operator" | "them"; dueAt?: string } };
  judgement?: { verdict: "vendor" | "spam" | "scam"; reason?: string; domain?: string };
}

export const factsOf = (event: StoredCardeaEvent): CardeaFacts => event.facts as CardeaFacts;

const INTERACTION_OUTCOME: Partial<Record<MailOutcomeClassification, InteractionOutcome>> = {
  confirmation: "confirmation", rejection: "rejected", interview: "interview", offer: "offer",
};
const BEFORE_INTERVIEW: readonly ApplicationStage[] = ["applied", "viewed", "assessment", "screen", "proposed", "ghosted"];
const BEFORE_ASSESSMENT: readonly ApplicationStage[] = ["applied", "viewed", "ghosted"];
/** A call that names no booking was the booked interview only when it started this close to it. */
const SAME_START = 30 * 60_000;

interface Context { event: StoredCardeaEvent; facts: CardeaFacts; evidence: string; db: DatabaseSync; now: string }

/** Where a change is recorded as coming from: the source's link, or the event when it has none. */
export const evidenceOf = (event: StoredCardeaEvent): string => event.sourceUrl ?? `cardea:${event.eventId}`;

export function applyCardeaEvent(event: StoredCardeaEvent, opts: { db: DatabaseSync; now: string }): string[] {
  const ctx: Context = { ...opts, event, facts: factsOf(event), evidence: evidenceOf(event) };
  if (event.gigKey === undefined && event.personId === undefined && event.companyId === undefined) return [];
  const changes = record(ctx) ? ["history"] : [];
  const { gigKey } = event;
  const application = gigKey ? listApplicationLedger({ db: opts.db }).find((a) => a.gigKey === gigKey) : undefined;
  if (!gigKey || !application) return changes;
  const { message, booking, call } = ctx.facts;
  if (message) changes.push(...applyMessage(ctx, gigKey, application, message));
  if (booking) changes.push(...applyBooking(ctx, gigKey, booking));
  if (call) changes.push(...applyCall(ctx, gigKey, call));
  return changes;
}

function record({ event, facts, db, now }: Context): boolean {
  const about = facts.subject ? `: ${facts.subject}` : "";
  const when = facts.booking?.invite.startsAt ?? "";
  const [kind, summary] = ((): [Parameters<typeof recordInteraction>[0]["kind"], string] => {
    switch (event.type) {
      case "message.received": return ["inbound-message", `Message from ${facts.who}${about}`];
      case "message.sent": return ["outbound-message", `Message to ${facts.who}${about}`];
      case "booking.made": return ["interview", `Booked for ${when}${about}`];
      case "booking.moved": return ["note", `Booking moved to ${when}${about}`];
      case "booking.cancelled": return ["note", `Booking for ${when} cancelled${about}`];
      case "call.completed": return ["call-note", `Call with ${facts.who}: ${facts.call!.summary}${facts.call!.nextStep ? `\nNext step: ${facts.call!.nextStep.text}` : ""}`];
      default: return ["fact", `Cardea judged ${facts.who} as ${facts.judgement!.verdict}${facts.judgement!.reason ? `: ${facts.judgement!.reason}` : ""}`];
    }
  })();
  const outcome = event.type === "message.received" ? INTERACTION_OUTCOME[facts.message!.outcome] : undefined;
  return recordInteraction({
    personId: event.personId, companyId: event.companyId, gigKey: event.gigKey, kind, summary,
    ...(outcome ? { outcome } : {}), occurredAt: event.occurredAt, source: "cardea", externalRef: `cardea:${event.eventId}`,
  }, { db, now }).created;
}

type Application = ReturnType<typeof listApplicationLedger>[number];

function applyMessage(ctx: Context, gigKey: string, application: Application, message: NonNullable<CardeaFacts["message"]>): string[] {
  const { event, evidence, db, now } = ctx;
  const at = event.occurredAt;
  if (message.timeUncertain || (application.dateKnown && at < application.submittedAt)) return [];
  const changes: string[] = [];
  if (event.type === "message.sent") {
    const last = application.lastInboundMessageAt;
    if (last && last <= at && setApplicationThread(gigKey, { lastInboundAt: last, replied: true }, { db })) changes.push("replied");
    return changes;
  }
  const replied = message.operatorWroteAt !== undefined && message.operatorWroteAt > at
    || listCardeaEvents({ gigKey, types: ["message.sent"] }, { db }).some((e) => e.status === "applied" && e.occurredAt > at && !factsOf(e).message?.timeUncertain);
  if (setApplicationThread(gigKey, { lastInboundAt: at, replied }, { db })) changes.push(replied ? "last message" : "waiting for your reply");

  const gig = getGig(gigKey, { db });
  if (!gig || gig.status === "ignored") return changes;
  const { stage } = application;
  // The day an undated application was first seen says nothing about when it moved.
  const newerStage = application.stageUpdatedAt !== null && at < application.stageUpdatedAt && (application.dateKnown || stage !== "applied");
  if (stage !== "withdrawn" && !newerStage) {
    const move = (to: ApplicationStage) => {
      if (setApplicationStage(gigKey, to, { source: "cardea", evidence, at }, { db }).changed) changes.push(`stage: ${to}`);
    };
    const { outcome } = message;
    if (outcome === "rejection" && stage !== "rejected") move("rejected");
    else if (outcome === "closed" && message.closureReason && gig.outcomeSource !== "manual" && stage !== "rejected" && stage !== "expired") {
      const learned = { db, learnedFrom: "cardea" as const, evidence, at };
      setStatus(gigKey, "archived", learned);
      setOutcome(gigKey, message.closureReason, evidence, learned);
      changes.push("closed");
    } else if (!message.bulk && outcome === "offer" && stage !== "offer" && stage !== "rejected" && stage !== "expired") move("offer");
    else if (!message.bulk && outcome === "interview" && BEFORE_INTERVIEW.includes(stage)) move("interview");
    else if (!message.bulk && outcome === "assessment" && BEFORE_ASSESSMENT.includes(stage)) move("assessment");
  }
  if (message.invite && !message.bulk && !hasNewerWord(event, gigKey, [message.invite.uid ?? message.threadUid], message.threadUid, db)) {
    const saved = ingestInvite(gigKey, message.invite, {
      source: message.invite.startsAt || message.invite.cancelled ? "calendar" : "mail", evidence, at, stageSource: "cardea",
      threadUid: message.threadUid, followStage: message.outcome !== "interview",
    }, { db, now });
    if (saved) changes.push(saved.created ? "interview round added" : "interview round updated");
    if (saved?.stage?.changed) changes.push(`stage: ${saved.stage.to}`);
  }
  return changes;
}

const bookingKey = (event: StoredCardeaEvent, id: string) => `b:${event.account}:${id}`;

/** Every id this booking's round may be on file under, the best one first. */
function bookingUids(event: StoredCardeaEvent, bookingId: string | undefined, calendarUid: string | undefined, db: DatabaseSync): string[] {
  const uids = calendarUid ? [calendarUid] : [];
  if (bookingId) {
    for (const e of listCardeaConversation([bookingKey(event, bookingId)], { db })) {
      const earlier = factsOf(e).booking?.calendarUid;
      if (earlier) uids.push(earlier);
    }
    uids.push(`cardea:${event.account}:${bookingId}`);
  }
  return [...new Set(uids)];
}

const threadUidOf = (event: StoredCardeaEvent): string | undefined => {
  const prefix = `t:${event.channel}:${event.account}:`;
  return event.otherKey?.startsWith(prefix) ? `mail-thread:${event.otherKey.slice(prefix.length)}` : undefined;
};

/** A later booking event or invite for the same meeting was already applied, so this one, arriving late, must not undo it. */
function hasNewerWord(event: StoredCardeaEvent, gigKey: string, uids: readonly string[], threadUid: string | undefined, db: DatabaseSync): boolean {
  return listCardeaEvents({ gigKey }, { db }).some((e) => {
    if (e.id === event.id || e.status !== "applied" || e.occurredAt <= event.occurredAt) return false;
    const { booking, message } = factsOf(e);
    if (booking) {
      const theirs = bookingUids(e, booking.id, booking.calendarUid, db);
      // Without a calendar id on the booking, the thread they share is what ties an invite to it.
      const byThread = theirs.every((uid) => uid.startsWith("cardea:")) || uids.every((uid) => uid === threadUid);
      return theirs.some((uid) => uids.includes(uid)) || (event.type === "message.received" && byThread && threadUid !== undefined && threadUidOf(e) === threadUid);
    }
    const theirs = message?.invite && !message.bulk && !message.timeUncertain ? [message.invite.uid] : [];
    return theirs.some((uid) => uid && uids.includes(uid));
  });
}

function applyBooking({ event, evidence, db, now }: Context, gigKey: string, booking: NonNullable<CardeaFacts["booking"]>): string[] {
  const uids = bookingUids(event, booking.id, booking.calendarUid, db);
  if (hasNewerWord(event, gigKey, uids, threadUidOf(event), db)) return [];
  const uid = uids.find((u) => findInterviewRoundByUid(gigKey, u, { db })) ?? uids[0]!;
  const cancelled = event.type === "booking.cancelled";
  const threadUid = threadUidOf(event);
  const threadId = threadUid?.slice("mail-thread:".length);
  const saved = ingestInvite(gigKey, { ...booking.invite, uid, cancelled }, {
    source: "calendar", evidence, at: event.occurredAt, stageSource: "cardea", ...(threadUid ? { threadUid } : {}),
  }, { db, now });
  if (!cancelled && booking.invite.startsAt) {
    reconcileCalendarInviteSync({
      uid, startsAt: booking.invite.startsAt, ...(booking.invite.endsAt ? { endsAt: booking.invite.endsAt } : {}), summary: booking.invite.summary ?? undefined,
      attendees: booking.invite.people.map((p) => p.email || p.name).filter((v): v is string => Boolean(v)), gigKey, threadId,
    }, { db, now });
  }
  if (!saved) return [];
  return [cancelled ? "interview round cancelled" : saved.created ? "interview round added" : "interview round updated",
    ...(saved.stage?.changed ? [`stage: ${saved.stage.to}`] : [])];
}

function applyCall({ event, evidence, db, now }: Context, gigKey: string, call: NonNullable<CardeaFacts["call"]>): string[] {
  const all = listInterviewRounds({ gigKey }, { db });
  const rounds = all.filter((r) => r.outcome !== "cancelled");
  const uids = bookingUids(event, call.bookingId, call.calendarUid, db);
  let round: StoredInterviewRound | undefined = [...rounds, ...all].find((r) => r.externalUid && uids.includes(r.externalUid));
  if (round?.outcome === "cancelled" && call.purpose === "other") return [];
  // A call that names its booking, or was about something else, is never taken for another interview nearby.
  if (!round && uids.length === 0 && call.purpose !== "other") {
    const near = rounds.filter((r) => r.startsAt && Math.abs(Date.parse(r.startsAt) - Date.parse(call.startedAt)) <= SAME_START);
    if (near.length === 1) round = near[0];
  }
  const meta = { source: "calendar" as const, stageSource: "cardea" as const, at: event.occurredAt };
  let created = false;
  if (!round) {
    if (call.purpose === "other") return [];
    const type = call.purpose === "screen" ? "recruiter" : call.roundType;
    ({ round, created } = addRound(gigKey, { type, startsAt: call.startedAt, endsAt: call.endedAt ?? null, timeZone: "UTC", externalUid: uids[0] ?? `cardea-call:${event.eventId}`, evidence }, meta, { db, now }));
  }
  // The owner's own write-up stands; the call's summary is in the history either way.
  if (round.debriefedAt) return [];
  const before = listApplicationLedger({ db }).find((a) => a.gigKey === gigKey)?.stage;
  // A call on a booking that was called off shows it took place after all.
  updateInterviewRound(round.id, { debriefedAt: call.endedAt ?? event.occurredAt, ...(round.outcome === "cancelled" ? { outcome: null } : {}) }, { db, now });
  updateRound(round.id, { notes: round.notes ? `${round.notes}\n\n${call.summary}` : call.summary, evidence }, meta, { db, now });
  const after = listApplicationLedger({ db }).find((a) => a.gigKey === gigKey)?.stage;
  return [created ? "interview round added" : "interview round written up", ...(after && after !== before ? [`stage: ${after}`] : [])];
}
