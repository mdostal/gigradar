/**
 * What Cardea is told before it answers someone (PANT-4785): the job, where
 * it stands, what was said, the pay rules by reference, and what must not be
 * said. Read-only. It never carries the owner's own figures, private notes,
 * remembered facts, or anything about another application.
 */
import type { DatabaseSync } from "node:sqlite";
import { nextStepFor } from "../apply/interview-rounds.js";
import { findCardeaEvent, listCardeaEvents, type StoredCardeaEvent } from "../store/cardea-events.js";
import { listApplicationLedger, listStageHistory } from "../store/applications.js";
import { getDb } from "../store/db.js";
import { getGig, resolveGigKey } from "../store/gigs.js";
import { listInterviewRounds } from "../store/interview-rounds.js";
import { listInteractions, type InteractionKind } from "../store/people.js";
import type { Rate } from "../types.js";
import { agreedNextByGig } from "./agreed.js";
import { CARDEA_CONTRACT_VERSION, type CardeaApplicationContext, type CardeaContextAnswer, type CardeaContextRequest, type CardeaPayRule } from "./contract.js";
import { answeredThreadIsTheirs, conversationKeysOf, reportOf } from "./report.js";
import { matchCardeaEvent } from "./match.js";
import { factsOf } from "./apply.js";

const HISTORY_MAX = 30;

/** What an entry that did not come from Cardea is told as. Its own words may be the owner's, so they stay here. */
const OWN_ENTRY: Partial<Record<InteractionKind, string>> = {
  "inbound-message": "Message from them", "outbound-message": "Message to them", interview: "Interview", "application-viewed": "They viewed the application",
};

export interface CardeaSettings {
  /** `profileId` is the config's own id; only `id` and `label` are sent. */
  payRules: (CardeaPayRule & { profileId: string })[];
  /** The owner's own list, added to the rules below. */
  mustNotSay: string[];
}

/** Hold for every answer, whoever the owner is. */
export const ALWAYS_UNSAID: readonly string[] = [
  "Any pay figure, minimum, expectation or current pay. Pay rules are given by reference only; a figure comes from the owner.",
  "Other applications, interviews, offers or companies the owner is talking to.",
  "Acceptance of an offer, a rate, a start date or a contract. Only the owner commits.",
  "The owner's private notes, or that notes are kept.",
  "Anything about the owner that is not in this answer. Say it will be checked instead of guessing.",
];

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** From the raw config. A digit in a pay profile's id or label may be the figure itself, so such an id is sent as its place in the list and such a label not at all. */
export function cardeaSettingsFrom(raw: Record<string, unknown>): CardeaSettings {
  const profiles = record(raw.needs).engagementProfiles;
  const said = record(raw.cardea).mustNotSay;
  return {
    payRules: (Array.isArray(profiles) ? profiles : []).map(record)
      .flatMap((p, i) => (typeof p.id === "string" ? [{ ...p, profileId: p.id, id: /\d/.test(p.id) ? `pay-rule-${i + 1}` : p.id }] : []))
      .map((p: { profileId: string; id: string; label?: unknown }) => ({ profileId: p.profileId, id: p.id, ...(typeof p.label === "string" && !/\d/.test(p.label) ? { label: p.label } : {}) })),
    mustNotSay: Array.isArray(said) ? said.filter((s): s is string => typeof s === "string") : [],
  };
}

function posted(rate: Rate | undefined): string | null {
  if (!rate || (rate.min === undefined && rate.max === undefined)) return null;
  const { min, max, unit } = rate;
  if (min !== undefined && max !== undefined) return `${min} to ${max} per ${unit}`;
  return min !== undefined ? `from ${min} per ${unit}` : `up to ${max} per ${unit}`;
}

export function applicationContext(gigKey: string, settings: CardeaSettings, opts: { db?: DatabaseSync; now?: string } = {}): CardeaApplicationContext | undefined {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const gig = getGig(gigKey, { db, readOnly: true });
  if (!gig) return undefined;
  const application = listApplicationLedger({ db }).find((a) => a.gigKey === gigKey);
  const rounds = listInterviewRounds({ gigKey }, { db });
  const contacts = listInteractions({ gigKeys: [gigKey] }, { db })
    // Notes and facts are the owner's own, except the ones an event from Cardea left.
    .filter((i) => OWN_ENTRY[i.kind] !== undefined || (i.source === "cardea" && (i.kind === "call-note" || i.kind === "note")));
  const links = new Map(listCardeaEvents({ gigKey }, { db }).map((e) => [`cardea:${e.eventId}`, e.sourceUrl]));
  const history = [
    // Other events in it can be a label or remark of the owner's own.
    ...listStageHistory({ gigKey }, { db }).filter((h) => h.kind === "stage").map((h) => ({ at: h.at, what: `Stage: ${h.toStage}` })),
    ...contacts.map((i) => {
      const source = i.externalRef ? links.get(i.externalRef) : undefined;
      return { at: i.occurredAt, what: i.source === "cardea" ? i.summary : OWN_ENTRY[i.kind]!, ...(source ? { source } : {}) };
    }),
  ].sort((a, b) => a.at.localeCompare(b.at)).slice(-HISTORY_MAX);
  const agreed = agreedNextByGig({ db, gigKey }).get(gigKey);
  const matched = new Set(gig.matchedProfileIds ?? []);
  const applying = settings.payRules.filter((rule) => matched.has(rule.profileId));
  return {
    gigKey, title: gig.title, company: gig.company ?? null, listingUrl: gig.url,
    stage: application?.stage ?? null, submittedAt: application?.dateKnown ? application.submittedAt : null,
    rounds: rounds.map((r) => ({ type: r.type, startsAt: r.startsAt, timeZone: r.timeZone, outcome: r.outcome })),
    history,
    nextStep: nextStep(application, contacts, rounds, now),
    agreedNext: agreed ? { text: agreed.text, at: agreed.at, dueAt: agreed.dueAt } : null,
    payRules: (applying.length ? applying : settings.payRules).map(({ id, label }) => ({ id, ...(label ? { label } : {}) })),
    postedPay: posted(gig.compAnomaly?.originalRate ?? gig.rate),
    mustNotSay: [...ALWAYS_UNSAID, ...settings.mustNotSay],
  };
}

type Ledger = ReturnType<typeof listApplicationLedger>[number];

function nextStep(application: Ledger | undefined, contacts: { kind: string; occurredAt: string }[], rounds: ReturnType<typeof listInterviewRounds>, now: string): CardeaApplicationContext["nextStep"] {
  if (application && ["rejected", "withdrawn", "expired"].includes(application.stage)) return { action: "none", text: `The application is closed (${application.stage}).`, at: application.stageUpdatedAt };
  const last = contacts.filter((c) => c.kind === "inbound-message" || c.kind === "outbound-message").sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).at(-1);
  const inbound = application?.lastInboundMessageAt;
  if (inbound && application.repliedSinceInbound === false && (!last || last.occurredAt <= inbound || last.kind === "inbound-message")) return { action: "reply", text: "They wrote last. An answer is due.", at: inbound };
  if (inbound === null || inbound === undefined) {
    if (last?.kind === "inbound-message") return { action: "reply", text: "They wrote last. An answer is due.", at: last.occurredAt };
  }
  const upcoming = application && nextStepFor(application.stage, application.stageUpdatedAt, rounds, now);
  if (upcoming?.kind === "attend") return { action: "prepare", text: upcoming.label, at: upcoming.at };
  if (last?.kind === "outbound-message" || (inbound && application?.repliedSinceInbound)) return { action: "wait", text: "Our side wrote last. Wait for their answer.", at: last?.kind === "outbound-message" ? last.occurredAt : null };
  return upcoming ? { action: upcoming.kind === "schedule" ? "reply" : "none", text: upcoming.label, at: upcoming.at } : { action: "none", text: "Nothing is due.", at: null };
}

/** Answers "what do I need to know before I answer?". Asks the owner nothing and changes nothing. */
export function cardeaContext(request: CardeaContextRequest, settings: CardeaSettings, opts: { db?: DatabaseSync; now?: string } = {}): CardeaContextAnswer {
  const db = opts.db ?? getDb();
  const answer = (match: CardeaContextAnswer["match"], unsure = false): CardeaContextAnswer => {
    const application = match.status === "matched" && match.gigKey ? applicationContext(match.gigKey, settings, { ...opts, db }) : undefined;
    return {
      contractVersion: CARDEA_CONTRACT_VERSION, match, threadIsTheirs: answeredThreadIsTheirs(match, unsure),
      ...(application ? { application } : {}), mustNotSay: [...ALWAYS_UNSAID, ...settings.mustNotSay],
    };
  };
  if (request.gigKey) {
    const gigKey = resolveGigKey(request.gigKey, { db });
    return answer(gigKey && getGig(gigKey, { db, readOnly: true }) ? { status: "matched", gigKey } : { status: "none" });
  }
  if (request.eventId) {
    const event: StoredCardeaEvent | undefined = findCardeaEvent({ eventId: request.eventId, messageRef: null }, { db });
    if (event) return answer(reportOf(event, db), factsOf(event).unsure);
  }
  const channel = request.channel ?? "email";
  const account = request.account ?? "";
  const { keys, personKey } = conversationKeysOf({ channel, account, threadId: request.threadId, person: request.person });
  if (!keys.length && !request.person) return answer({ status: "none" });
  const match = matchCardeaEvent({ account, channel, conversationKeys: keys, personKey, threadId: request.threadId, person: request.person }, { db });
  const { gigKey, personId, companyId } = match;
  if (match.status === "could-be") return answer({ status: "could-be", candidates: match.candidates });
  if (match.status === "none") return answer({ status: "none" }, match.unsure);
  return answer({ status: "matched", ...(gigKey ? { gigKey } : {}), ...(personId !== undefined ? { personId } : {}), ...(companyId !== undefined ? { companyId } : {}) });
}
