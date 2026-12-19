import { ingestInvite } from "../apply/interview-rounds.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { ROUND_TYPES } from "../store/round-types.js";
import { getSchedulingRequest, markSchedulingAnswered } from "./requests.js";

/** A confirmed booking can come from a snapshot, a manual entry, or a future provider adapter. */
export interface BookingConfirmation {
  requestId: number;
  startsAt: string;
  link: string;
}

export function recordConfirmedBooking(confirmation: BookingConfirmation, { db = getDb() }: DbOption = {}) {
  const startsAt = new Date(confirmation.startsAt);
  const link = new URL(confirmation.link);
  if (!Number.isFinite(startsAt.getTime()) || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(confirmation.startsAt) ||
      !["https:", "http:"].includes(link.protocol)) {
    throw new Error("A confirmed booking needs a time with an offset and an HTTP(S) meeting link.");
  }
  return withTransaction(db, () => {
    const request = getSchedulingRequest(confirmation.requestId, { db });
    if (!request?.gigKey) throw new Error("Link the scheduling request to an application first.");
    const type = ROUND_TYPES.find((type) => type === request.meetingType) ?? "other";
    const result = ingestInvite(request.gigKey, {
      uid: `scheduling:${request.id}`, summary: null, startsAt: startsAt.toISOString(), endsAt: null,
      timeZone: "UTC", people: [], link: link.href, cancelled: false, type,
    }, {
      source: "manual", evidence: `scheduling:${request.id}`,
      threadUid: request.channel === "mail" ? `mail-thread:${request.threadId}` : undefined,
    }, { db });
    markSchedulingAnswered(request.id, { db });
    return result;
  });
}
