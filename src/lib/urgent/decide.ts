/**
 * Which events deserve a text to the owner (PANT-4904), and the log of every
 * decision, sent or not. GigRadar decides; Cardea sends (deliver.ts). Only
 * six kinds of event qualify, and an event from someone not on file never
 * does, whatever it says. The text names the event and the next step; it
 * never carries a subject, a message body or a secret.
 */
import type { DatabaseSync } from "node:sqlite";
import { formatInZone } from "../apply/zoned-time.js";
import type { CardeaFacts } from "../cardea/apply.js";
import { isOutreachEvent, type CardeaConversationEvent, type CardeaEvent } from "../cardea/contract.js";
import { CONSUMER_EMAIL_DOMAINS } from "../forensics/counterparty-vet.js";
import { isAtsMailDomain, senderDomain, trustedSender } from "../inbox/outcomes.js";
import { listCardeaConversation, type StoredCardeaEvent } from "../store/cardea-events.js";
import { getDb } from "../store/db.js";
import { getGig } from "../store/gigs.js";
import { getCompany, getPerson, listCompanies } from "../store/people.js";
import { cancelUrgentAlert, findLiveUrgentAlert, insertUrgentAlert, listUrgentAlerts, type UrgentAlert } from "../store/urgent-alerts.js";
import { asksByTomorrow, claimsAccountProblem, dueByTomorrow, localDay, nextOpening, saysOffer, todayAndTomorrow, within48Hours, workReady } from "./rules.js";
import type { UrgentKind, UrgentSettings } from "./settings.js";

interface Options { db?: DatabaseSync; now?: string }

const MAX_TEXT = 300;
const LINK_ALONE = ", sender not confirmed";
const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

interface Candidate {
  kind: UrgentKind;
  dedupeKey: string;
  text: string;
  /** Why it is urgent, for the log. */
  why: string;
}

interface Decision {
  source: string;
  sourceRef: string;
  gigKey?: string | null;
  sourceUrl?: string | null;
  candidate?: Candidate;
  /** Why nothing is sent, when nothing is. */
  skip?: string;
  /** Kind recorded on a skipped decision, when there was one. */
  kind?: UrgentKind;
  notBefore?: string;
}

/** Writes the one decision row; a candidate becomes a pending alert unless something stops it. */
function decide(d: Decision, settings: UrgentSettings, { db, now }: { db: DatabaseSync; now: string }): UrgentAlert {
  const base = { source: d.source, sourceRef: d.sourceRef, gigKey: d.gigKey ?? null, sourceUrl: d.sourceUrl ?? null, decidedAt: now, notBefore: null, text: null };
  const skipped = (reason: string, kind?: UrgentKind | null, dedupeKey?: string | null) =>
    insertUrgentAlert({ ...base, status: "skipped", reason, kind: kind ?? null, dedupeKey: dedupeKey ?? null }, { db });
  const c = d.candidate;
  if (!c) return skipped(d.skip ?? "not urgent", d.kind);
  if (!settings.enabled) return skipped(`${c.why}, but urgent texts are off (urgentAlerts.enabled)`, c.kind, c.dedupeKey);
  if (!settings.kinds.includes(c.kind)) return skipped(`${c.why}, but "${c.kind}" is not in urgentAlerts.kinds`, c.kind, c.dedupeKey);
  const had = findLiveUrgentAlert(c.dedupeKey, { db });
  if (had) return skipped(`${c.why}, but alert #${had.id} already ${had.status === "sent" ? "texted" : "holds"} this; one text per event`, c.kind, c.dedupeKey);
  const ready = d.notBefore && d.notBefore > now ? d.notBefore : now;
  const opening = nextOpening(ready, settings.hours, settings.timeZone);
  const waits = opening !== ready ? ` (waits for your hours, ${settings.hours!.from}-${settings.hours!.to})` : "";
  return insertUrgentAlert({ ...base, status: "pending", reason: `${c.why}${waits}`, kind: c.kind, dedupeKey: c.dedupeKey, text: cut(c.text, MAX_TEXT), notBefore: opening === now ? null : opening }, { db });
}

// ---- Cardea events ------------------------------------------------------------------------------------------------

/** Domains that can speak for one company: not a free mailbox, not an applicant-tracking system. */
function ownDomains(event: CardeaConversationEvent): string[] {
  const addresses = [event.person?.address, ...("booking" in event ? event.booking.people.map((p) => p.email) : [])];
  const own = event.account.toLowerCase();
  return [...new Set(addresses.filter((a): a is string => !!a && a.toLowerCase() !== own).map((a) => senderDomain(a)))]
    .filter((d): d is string => d !== undefined && !CONSUMER_EMAIL_DOMAINS.has(d) && !isAtsMailDomain(d));
}

/** Who on file the event is from, in words; undefined for a cold sender. */
function onFile(event: CardeaConversationEvent, stored: StoredCardeaEvent, db: DatabaseSync): string | undefined {
  if (stored.personId !== undefined) return "a person on file";
  if (stored.companyId !== undefined) return "a company on file";
  const domains = ownDomains(event);
  const company = listCompanies({ db }).find((c) => c.domain && domains.some((d) => d === c.domain!.toLowerCase() || d.endsWith(`.${c.domain!.toLowerCase()}`)));
  if (company) return "a company on file";
  if (stored.gigKey && !(stored.matchedBy?.endsWith(LINK_ALONE) ?? false)) {
    // A call the owner had is with whoever the job is with.
    if (event.type === "call.completed") return "a job on file";
    const gig = getGig(stored.gigKey, { db });
    const addresses = [event.person?.address, ...("booking" in event ? event.booking.people.map((p) => p.email) : [])];
    const all = addresses.map((a) => (a ? senderDomain(a) : undefined)).filter((d): d is string => !!d && !CONSUMER_EMAIL_DOMAINS.has(d));
    if (gig && all.some((d) => trustedSender(d, gig))) return "a job on file";
  }
  return undefined;
}

/** What the event is about, as the owner knows it: "Platform Lead at Northwind Robotics". Never the subject. */
function labelOf(stored: StoredCardeaEvent, db: DatabaseSync): { label: string; target: string } {
  const gig = stored.gigKey ? getGig(stored.gigKey, { db }) : undefined;
  if (gig) return { label: gig.company ? `${gig.title} at ${gig.company}` : gig.title, target: `gig:${gig.key}` };
  const company = stored.companyId !== undefined ? getCompany({ id: stored.companyId }, { db }) : undefined;
  const person = stored.personId !== undefined ? getPerson(stored.personId, { db }) : undefined;
  if (person) return { label: person.company ? `${person.name} (${person.company.name})` : person.name, target: company ? `company:${company.id}` : `person:${person.id}` };
  if (company) return { label: company.name, target: `company:${company.id}` };
  return { label: "a contact on file", target: stored.personKey ? `key:${stored.personKey}` : `event:${stored.eventId}` };
}

function bookingCandidate(event: Extract<CardeaEvent, { booking: unknown }>, stored: StoredCardeaEvent, label: string, settings: UrgentSettings, opts: { db: DatabaseSync; now: string }): Candidate | undefined {
  const { booking } = event;
  const keys = [stored.conversationKey, stored.otherKey].filter((k): k is string => !!k);
  const before = listCardeaConversation(keys, { db: opts.db })
    .filter((e) => e.id !== stored.id && e.type.startsWith("booking.") && e.occurredAt <= stored.occurredAt)
    .map((e) => (e.facts as CardeaFacts).booking)
    .filter((b) => b?.id === booking.id && b.invite.startsAt)
    .at(-1)?.invite.startsAt ?? undefined;
  const soon = within48Hours(booking.startsAt, opts.now) || (event.type === "booking.moved" && !!before && within48Hours(before, opts.now));
  if (!soon) return undefined;
  const when = formatInZone(booking.startsAt, settings.timeZone);
  const verb = event.type === "booking.made" ? "booked" : event.type === "booking.moved" ? "moved" : "cancelled";
  const text = event.type === "booking.made" ? `GigRadar: call with ${label} booked for ${when}. Next: prepare and confirm you can make it.`
    : event.type === "booking.moved" ? `GigRadar: call with ${label} moved${before ? ` from ${formatInZone(before, settings.timeZone)}` : ""} to ${when}. Next: check the new time works for you.`
    : `GigRadar: call with ${label} on ${when} was cancelled. Next: decide whether to ask for a new time.`;
  return { kind: "booking-soon", dedupeKey: `booking:${event.account.toLowerCase()}:${booking.id}:${event.type}:${booking.startsAt}`, text, why: `a call within 48 hours was ${verb}` };
}

function cardeaCandidate(event: CardeaConversationEvent, stored: StoredCardeaEvent, settings: UrgentSettings, opts: { db: DatabaseSync; now: string }): Candidate | { skip: string; kind?: UrgentKind } | undefined {
  const { db, now } = opts;
  const zone = settings.timeZone;
  const { label, target } = labelOf(stored, db);
  if (event.type === "message.received") {
    const facts = stored.facts as CardeaFacts;
    const text = event.message.text;
    const subject = event.message.subject ?? "";
    if (facts.message?.outcome === "offer" || saysOffer(`${subject}\n${text}`)) {
      return { kind: "offer", dedupeKey: `offer:${target}`, text: `GigRadar: an offer for ${label}. Next: read it in your mail and answer them.`, why: "an offer" };
    }
    const work = workReady(`${subject}\n${text}`, now, zone);
    if (work === "start") return { kind: "work-ready", dedupeKey: `work:${target}:start`, text: `GigRadar: paid work for ${label} is ready to start. Next: confirm the start with them.`, why: "paid work ready to start" };
    if (work === "lapse") return { kind: "work-ready", dedupeKey: `work:${target}:lapse`, text: `GigRadar: paid work for ${label} is about to lapse. Next: renew it or answer them before it ends.`, why: "paid work about to lapse" };
    const day = asksByTomorrow(`${subject}\n${text}`, now, zone);
    if (day) {
      const [today] = todayAndTomorrow(now, zone);
      const when = day === today ? "today" : "tomorrow";
      return { kind: "due-soon", dedupeKey: `due:${target}:${day}`, text: `GigRadar: ${label} needs an answer or a signature by ${when}. Next: open their message and reply.`, why: `an answer or signature due ${when}` };
    }
    if (claimsAccountProblem(subject, text)) {
      return { skip: "the mail claims an account problem, which is never taken from mail: check the site yourself, never through the mail's link, then report it with report_account_problem", kind: "account-problem" };
    }
    return undefined;
  }
  if ("booking" in event) return bookingCandidate(event, stored, label, settings, opts);
  if (event.type === "call.completed") {
    const next = event.call.nextStep;
    if (!next || next.by === "them") return undefined;
    const day = next.dueAt && dueByTomorrow(next.dueAt, now, zone) ? localDay(next.dueAt, zone) : asksByTomorrow(next.text, now, zone);
    if (!day) return undefined;
    const [today] = todayAndTomorrow(now, zone);
    const when = day === today ? "today" : "tomorrow";
    return { kind: "due-soon", dedupeKey: `due:${target}:${day}`, text: `GigRadar: after your call with ${label}, your next step is due ${when}. Next: see the call notes in GigRadar and do it.`, why: `the next step agreed on a call is due ${when}` };
  }
  return undefined;
}

/**
 * Decides about one event Cardea handed over, once (a re-sent event is never
 * looked at again). Every event gets one row in the log, texted or not.
 */
export function considerCardeaEvent(event: CardeaEvent, stored: StoredCardeaEvent, settings: UrgentSettings, options: Options = {}): UrgentAlert {
  const opts = { db: options.db ?? getDb(), now: options.now ?? new Date().toISOString() };
  const where = { source: "cardea", sourceRef: stored.eventId, gigKey: stored.gigKey ?? null, sourceUrl: stored.sourceUrl };
  if (event.type === "message.sent" || event.type === "sender.judged" || isOutreachEvent(event)) return decide({ ...where, skip: "not urgent: nothing the owner has to act on" }, settings, opts);
  const found = cardeaCandidate(event, stored, settings, opts);
  if (!found) return decide({ ...where, skip: "not urgent" }, settings, opts);
  if ("skip" in found) return decide({ ...where, skip: found.skip, kind: found.kind }, settings, opts);
  const who = onFile(event, stored, opts.db);
  if (!who) return decide({ ...where, kind: found.kind, skip: `${found.why} claimed by a sender not on file; a cold sender never triggers a text` }, settings, opts);
  return decide({ ...where, candidate: { ...found, why: `${found.why}, from ${who}` } }, settings, opts);
}

// ---- Account problems ---------------------------------------------------------------------------------------------

export interface AccountProblemReport {
  /** One of `Config.accounts[].id`. */
  accountId: string;
  problem: "security" | "payment";
  /** True only once someone checked on the site itself (signed in directly), never through a mail's link. */
  confirmedOnSite: boolean;
}

/** A security or payment problem on one of the owner's accounts. Unconfirmed reports and unknown accounts are logged, never texted. */
export function reportAccountProblem(report: AccountProblemReport, raw: Record<string, unknown>, settings: UrgentSettings, options: Options = {}): UrgentAlert {
  const opts = { db: options.db ?? getDb(), now: options.now ?? new Date().toISOString() };
  const accounts = Array.isArray(raw.accounts) ? raw.accounts as { id?: unknown; label?: unknown; platform?: unknown }[] : [];
  const account = accounts.find((a) => a.id === report.accountId);
  const where = { source: "account", sourceRef: report.accountId };
  if (!account) return decide({ ...where, kind: "account-problem", skip: `no account "${report.accountId}" in config.accounts; only the owner's own accounts count` }, settings, opts);
  if (!report.confirmedOnSite) return decide({ ...where, kind: "account-problem", skip: `a ${report.problem} problem not confirmed on the site; check it by signing in directly, never through a mail's link` }, settings, opts);
  const name = typeof account.label === "string" ? account.label : String(account.platform ?? report.accountId);
  return decide({
    ...where,
    candidate: {
      kind: "account-problem", dedupeKey: `account:${report.accountId}:${report.problem}:${localDay(opts.now, settings.timeZone)}`,
      text: `GigRadar: a ${report.problem} problem on your ${name} account, confirmed on the site. Next: sign in to the site directly (not through any mail link) and fix it.`,
      why: `a ${report.problem} problem on an account of yours, confirmed on the site`,
    },
  }, settings, opts);
}

// ---- Runs blocked on the owner ------------------------------------------------------------------------------------

export interface BlockedRunReport {
  /** Stable reference for the run, e.g. "scan:linkedin". */
  runRef: string;
  /** When the run started waiting on the owner. */
  blockedSince: string;
  need: "sign-in" | "human-check";
  /** Short name of what is blocked, e.g. "the LinkedIn scan". No secrets, no message text. */
  what: string;
}

const NEED: Record<BlockedRunReport["need"], string> = { "sign-in": "a sign-in", "human-check": "a human check" };

/** A run waiting on something only the owner can clear. The text waits until it has been blocked for `blockedRunMinutes`. */
export function reportBlockedRun(report: BlockedRunReport, settings: UrgentSettings, options: Options = {}): UrgentAlert {
  const opts = { db: options.db ?? getDb(), now: options.now ?? new Date().toISOString() };
  const since = new Date(report.blockedSince).toISOString();
  const what = cut(report.what.replace(/\s+/g, " ").trim(), 80) || report.runRef;
  return decide({
    source: "run", sourceRef: report.runRef,
    notBefore: new Date(Date.parse(since) + settings.blockedRunMinutes * 60_000).toISOString(),
    candidate: {
      kind: "blocked-run", dedupeKey: `run:${report.runRef}:${since}`,
      text: `GigRadar: ${what} has waited on you for over ${settings.blockedRunMinutes} minutes. Next: do ${NEED[report.need]} so it can go on.`,
      why: `a run blocked on ${NEED[report.need]}`,
    },
  }, settings, opts);
}

/** The block cleared: a text that has not gone out yet is cancelled. Returns how many were. */
export function clearBlockedRun(runRef: string, options: Options = {}): number {
  const db = options.db ?? getDb();
  return listUrgentAlerts({ source: "run", sourceRef: runRef, status: "pending" }, { db })
    .filter((a) => cancelUrgentAlert(a.id, `${a.reason}; cleared before the text went out`, { db })).length;
}
