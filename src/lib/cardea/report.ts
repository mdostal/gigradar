/** What is said back about an event's match, and the keys conversations are found by (PANT-4785). */
import type { DatabaseSync } from "node:sqlite";
import { getCardeaQuestion, type StoredCardeaEvent } from "../store/cardea-events.js";
import type { CardeaAnswer, CardeaMatchReport } from "./contract.js";
import { handlesOf, type MatchClues } from "./match.js";

/** Keys an event's conversation is found by. Channel and account are part of each, so two mailboxes never mix. */
export function conversationKeysOf(e: { channel: string; account: string; threadId?: string; bookingId?: string; person?: MatchClues["person"] }) {
  const handle = handlesOf(e.channel, e.person)[0]?.handle.trim().toLowerCase();
  return {
    keys: [e.bookingId ? `b:${e.account}:${e.bookingId}` : undefined, e.threadId ? `t:${e.channel}:${e.account}:${e.threadId}` : undefined].filter((k): k is string => k !== undefined),
    personKey: handle ? `p:${e.channel}:${e.account}:${handle}` : null,
  };
}

export function reportOf(event: StoredCardeaEvent, db: DatabaseSync): CardeaMatchReport {
  const { gigKey, personId, companyId } = event;
  if (event.status === "waiting") {
    const question = event.questionId !== null ? getCardeaQuestion(event.questionId, { db }) : undefined;
    return { status: "could-be", candidates: question?.candidates ?? [] };
  }
  if (gigKey === undefined && personId === undefined && companyId === undefined) return { status: "none" };
  return { status: "matched", ...(gigKey ? { gigKey } : {}), ...(personId !== undefined ? { personId } : {}), ...(companyId !== undefined ? { companyId } : {}) };
}

/** Only a sure match to a job makes the thread the job search's own. */
export function answeredThreadIsTheirs(match: CardeaMatchReport, unsure = false): CardeaAnswer["threadIsTheirs"] {
  if (match.status === "none") return unsure ? "not-sure" : "no";
  return match.status === "matched" && match.gigKey ? "yes" : "not-sure";
}
