/**
 * What came of a LinkedIn outreach (PANT-4901): Cardea says a connection
 * request was accepted, or that the person answered. GigRadar picked the
 * person and wrote the draft; Cardea sent the approved text. The event names
 * GigRadar's own ids and nothing else, so an id this side does not know is
 * refused, never guessed. Contract: docs/cardea-events.md. Nothing here sends.
 */
import type { DatabaseSync } from "node:sqlite";
import { findCardeaEvent, insertCardeaEvent, type StoredCardeaEvent } from "../store/cardea-events.js";
import { getPerson, recordInteraction } from "../store/people.js";
import { sanitizeDeepLink } from "../store/unified-inbox.js";
import { getWarmLead, listWarmLeads, recordWarmLeadOutcome, type WarmLead } from "../store/warm-leads.js";
import type { CardeaOutreachEvent } from "./contract.js";

/** A sent lead that a reply can still move. A lead the owner closed (declined, referred) keeps what the owner said. */
const OPEN = new Set<WarmLead["status"]>(["sent", "no-reply"]);
const onLinkedIn = (lead: WarmLead) => lead.channel === null || lead.channel.trim().toLowerCase().startsWith("linkedin");

export type OutreachOutcome =
  | { refused: string }
  | { stored: StoredCardeaEvent; taken: boolean; changes: string[] };

/** The draft named, or the one sent draft out to the person named. Several sent drafts pick none. */
function resolve(event: CardeaOutreachEvent, db: DatabaseSync): { refused: string } | { personId: number; who: string; lead?: WarmLead; several: boolean } {
  const { draftId, personId } = event.outreach;
  if (draftId !== undefined) {
    const lead = getWarmLead(draftId, { db });
    if (!lead) return { refused: "outreach.draftId: GigRadar has no draft with this id" };
    if (personId !== undefined && personId !== lead.personId) return { refused: "outreach: draftId and personId name different people here" };
    return { personId: lead.personId, who: lead.personName, lead, several: false };
  }
  const person = getPerson(personId!, { db });
  if (!person) return { refused: "outreach.personId: GigRadar has no person with this id" };
  const out = listWarmLeads({ personId: person.id }, { db }).filter((l) => l.sentAt !== null && OPEN.has(l.status) && onLinkedIn(l));
  return { personId: person.id, who: person.name, ...(out.length === 1 ? { lead: out[0] } : {}), several: out.length > 1 };
}

/** Records the event once and applies it. Call inside a transaction. */
export function receiveOutreachOutcome(event: CardeaOutreachEvent, opts: { db: DatabaseSync; now: string }): OutreachOutcome {
  const { db, now } = opts;
  const had = findCardeaEvent({ eventId: event.eventId }, { db });
  if (had) return { stored: had, taken: false, changes: [] };
  const found = resolve(event, db);
  if ("refused" in found) return found;
  const { personId, who, lead, several } = found;
  // One acceptance and one first answer per draft (or per person when no draft is known), whatever the event id.
  const messageRef = JSON.stringify([event.type, lead ? `draft:${lead.id}` : `person:${personId}`]);
  const same = findCardeaEvent({ eventId: event.eventId, messageRef }, { db });
  if (same) return { stored: same, taken: false, changes: [] };

  const changes: string[] = ["history"];
  const at = event.occurredAt;
  if (event.type === "linkedin.replied" && lead?.sentAt && OPEN.has(lead.status)) {
    recordWarmLeadOutcome(lead.id, "replied", { at, summary: "Answered on LinkedIn. The answer is kept in Cardea." }, { db, now });
    changes.push("replied");
  } else {
    const accepted = event.type === "linkedin.accepted";
    recordInteraction({
      personId,
      // Accepting says nothing, so it does not count as their last word.
      kind: accepted ? "fact" : "inbound-message",
      occurredAt: at,
      summary: accepted ? "Accepted the LinkedIn connection request." : "Answered on LinkedIn. The answer is kept in Cardea.",
      source: "cardea",
      externalRef: `cardea:${event.eventId}`,
    }, { db, now });
    if (accepted) changes.push("connection accepted");
    else if (lead) changes.push(lead.sentAt ? `draft already ${lead.status}: kept` : "draft not marked sent here: kept");
  }
  if (several) changes.push("several drafts are out to this person: send draftId to move one");

  const stored = insertCardeaEvent({
    eventId: event.eventId, messageRef, type: event.type, account: event.account, channel: event.channel,
    conversationKey: `o:${personId}`, otherKey: null, personKey: null, occurredAt: at, receivedAt: now, status: "applied",
    matchedBy: event.outreach.draftId !== undefined ? "draftId" : "personId", questionId: null,
    sourceUrl: sanitizeDeepLink(event.sourceUrl) ?? null, facts: { who },
    personId, ...(lead ? { gigKey: lead.gigKey } : {}),
  }, { db });
  return { stored, taken: true, changes };
}
