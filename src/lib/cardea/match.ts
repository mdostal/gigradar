/**
 * Which job, person or company an event from Cardea is about (PANT-4785).
 * Strong clues decide; weak ones only make a list to ask about. Nothing here
 * writes, and what the other side claims about itself (its employer, a role
 * it names) never decides alone.
 */
import type { DatabaseSync } from "node:sqlite";
import { canonicalCompanyKey, sameCompanyRole } from "../apply/dedupe.js";
import { jobIdentities } from "../apply/job-url.js";
import { CONSUMER_EMAIL_DOMAINS } from "../forensics/counterparty-vet.js";
import { isAutomatedSender } from "../inbox/automated-sender.js";
import type { InboxMessage } from "../inbox/classify.js";
import { classifyMailOutcome, domainNamesCompany, isAtsMailDomain, isBulkMail, linksIn, namedRoles, senderDomain, trustedSender } from "../inbox/outcomes.js";
import { gigKeysForCardeaPerson, listCardeaConversation, listCardeaQuestions, type CardeaCandidate, type CardeaTarget } from "../store/cardea-events.js";
import { gigsWithRecordedApplication } from "../store/applications.js";
import { getGig, listGigs, resolveGigKey } from "../store/gigs.js";
import { gigKeysForMailThread } from "../store/inbox-followups.js";
import { findPersonByHandle, getCompany, getPerson, linkedinProfileHandle, listCompanies, listPeople, type StoredPerson } from "../store/people.js";
import type { StoredGig } from "../store/types.js";

const MAX_CANDIDATES = 10;
/** More links than this and the message is a list of jobs, not a message about one. */
const MAX_JOB_LINKS = 5;
const SAME_CONVERSATION = "same conversation";
const LINK = "link in the message";
/** Ends the reason of every match that rests on a link its unknown sender pasted, and of every match drawn from one. */
export const LINK_ALONE = ", sender not confirmed";
const LINK_NOT_ENOUGH = "the message links to it, but the sender is not known to speak for the company";

export interface MatchClues {
  account: string;
  channel: string;
  /** Keys that name exactly one conversation: a thread, a booking. */
  conversationKeys: string[];
  /** This person on this channel, across threads. */
  personKey: string | null;
  threadId?: string;
  person?: { name?: string; address?: string; profileUrl?: string; employer?: string };
  /** Other people on a booking. */
  attendees?: { name?: string; email?: string }[];
  about?: { gigKey?: string; listingUrl?: string; company?: string; title?: string };
  /** The message, or a booking's or call's title in the shape of one. Never stored. */
  message?: InboxMessage;
  /** The message carries an invite file. */
  invites?: boolean;
  /** Links that came beside the text. */
  links?: string[];
}

export type CardeaMatch = CardeaTarget & (
  | { status: "matched"; by: string }
  | { status: "could-be"; candidates: CardeaCandidate[] }
  /** `final`: someone already said this conversation is about none of the jobs here. `unsure`: list mail from a company applied to. */
  | { status: "none"; final: boolean; unsure?: boolean }
);

export function gigLabel(gig: Pick<StoredGig, "title" | "company">): string {
  return gig.company ? `${gig.title} at ${gig.company}` : gig.title;
}

export const restsOnLinkAlone = (by: string | null): boolean => by?.endsWith(LINK_ALONE) ?? false;

/** Handles the other side may be on file under, most exact first. */
export function handlesOf(channel: string, person: MatchClues["person"]): { channel: string; handle: string }[] {
  const handles: { channel: string; handle: string }[] = [];
  if (person?.address) {
    if (person.address.includes("@")) handles.push({ channel: "email", handle: person.address });
    handles.push({ channel, handle: person.address });
  }
  if (person?.profileUrl) {
    const handle = linkedinProfileHandle(person.profileUrl);
    handles.push(handle.startsWith("linkedin.com/in/") ? { channel: "linkedin", handle } : { channel, handle: person.profileUrl });
  }
  return handles;
}

function knownPerson(clues: MatchClues, db: DatabaseSync): StoredPerson | undefined {
  const handles = handlesOf(clues.channel, clues.person);
  if (!clues.person) for (const a of clues.attendees ?? []) if (a.email) handles.push({ channel: "email", handle: a.email });
  for (const handle of handles) {
    const person = findPersonByHandle(handle, { db });
    if (person) return person;
  }
  return undefined;
}

class Candidates {
  private readonly byRef = new Map<string, CardeaCandidate>();
  add(ref: string, label: string, reason: string): void {
    if (!this.byRef.has(ref)) this.byRef.set(ref, { ref, label, reason });
  }
  addGigs(gigs: Iterable<StoredGig>, reason: string): void {
    for (const gig of gigs) this.add(`gig:${gig.key}`, gigLabel(gig), reason);
  }
  get size(): number { return this.byRef.size; }
  list(): CardeaCandidate[] { return [...this.byRef.values()].slice(0, MAX_CANDIDATES); }
}

/** `strictOnly` uses only what cannot be faked or guessed, and never makes a list (a judged sender is not worth a question). */
export function matchCardeaEvent(clues: MatchClues, opts: { db: DatabaseSync; strictOnly?: boolean }): CardeaMatch {
  const { db } = opts;
  const person = knownPerson(clues, db);
  const known: CardeaTarget = person ? { personId: person.id, ...(person.company ? { companyId: person.company.id } : {}) } : {};
  const gigs = listGigs({}, { db });
  const byKey = new Map(gigs.map((gig) => [gig.key, gig]));
  const applied = gigsWithRecordedApplication(gigs.map((gig) => gig.key), { db });
  const applications = gigs.filter((gig) => applied.has(gig.key));
  const matched = (gigKey: string, by: string, linkAlone = false): CardeaMatch => ({ status: "matched", ...known, gigKey, by: linkAlone ? `${by}${LINK_ALONE}` : by });
  const found = new Candidates();
  const couldBe = (): CardeaMatch => ({ status: "could-be", ...known, candidates: found.list() });

  // 1. Cardea names the job.
  if (clues.about?.gigKey) {
    const key = resolveGigKey(clues.about.gigKey, { db });
    if (byKey.has(key)) return matched(key, "named by Cardea");
  }
  const onListing = (urls: readonly string[], from: readonly StoredGig[]) => {
    const wanted = jobIdentities(...urls);
    return wanted.size === 0 ? [] : from.filter((gig) => [...jobIdentities(gig.url, gig.applyUrl)].some((identity) => wanted.has(identity)));
  };
  if (clues.about?.listingUrl) {
    const hits = onListing([clues.about.listingUrl], gigs);
    if (hits.length === 1) return matched(hits[0]!.key, "listing link");
    found.addGigs(hits, "has the listing link Cardea sent");
  }

  const mail = clues.message;
  const outcome = mail ? classifyMailOutcome(mail) : "other";
  const bulk = mail ? isBulkMail(mail) : false;
  const domain = clues.person?.address ? senderDomain(clues.person.address) : undefined;
  const personGigs = new Set(person?.applications.map((a) => a.gigKey) ?? []);
  // Anyone can paste a listing's link, so word that would move the application needs a sender who can speak for it.
  const mayMove = mail !== undefined && !mail.sent && (outcome !== "other" || clues.invites === true);
  const domains = [...new Set([domain, ...(clues.attendees ?? []).map((a) => (a.email ? senderDomain(a.email) : undefined))])]
    .filter((d): d is string => d !== undefined && !CONSUMER_EMAIL_DOMAINS.has(d) && !isAtsMailDomain(d));
  const speaksFor = (gig: StoredGig) => personGigs.has(gig.key) || (domain !== undefined && trustedSender(domain, gig)) || domains.some((d) => trustedSender(d, gig));

  // 2. The same thread or booking as before, or an answer someone gave about it.
  const earlier = listCardeaConversation(clues.conversationKeys, { db });
  const answers = listCardeaQuestions({ conversationKeys: clues.conversationKeys }, { db }).filter((q) => q.answer);
  const askedIds = new Set(earlier.map((e) => e.questionId).filter((id): id is number => id !== null));
  for (const q of askedIds.size ? listCardeaQuestions({}, { db }) : []) if (askedIds.has(q.id) && q.answer && !answers.some((a) => a.id === q.id)) answers.push(q);
  const conversationGigs = new Set(earlier.filter((e) => e.status === "applied" && e.gigKey && e.type !== "sender.judged").map((e) => e.gigKey!));
  for (const answer of answers) if (answer.gigKey) conversationGigs.add(answer.gigKey);
  const settled = answers.at(-1);
  if (conversationGigs.size === 1 && found.size === 0) {
    const only = byKey.get([...conversationGigs][0]!);
    // A conversation known only by a link its sender pasted is no stronger than that link.
    const byLinkAlone = !answers.some((a) => a.gigKey) && earlier.filter((e) => e.status === "applied" && e.gigKey && e.type !== "sender.judged")
      .every((e) => restsOnLinkAlone(e.matchedBy)) && !(only && speaksFor(only));
    if (byLinkAlone && settled?.answer === "none") return { status: "none", ...known, final: true };
    if (!only || !byLinkAlone || !mayMove) return matched([...conversationGigs][0]!, SAME_CONVERSATION, byLinkAlone);
    found.addGigs([only], LINK_NOT_ENOUGH);
    return couldBe();
  }
  if (conversationGigs.size > 1) {
    found.addGigs([...conversationGigs].flatMap((key) => byKey.get(key) ?? []), "this conversation was linked to it before");
    if (!opts.strictOnly) return couldBe();
  }
  if (settled && !conversationGigs.size && found.size === 0) {
    if (settled.answer === "none") return { status: "none", ...known, final: true };
    return { status: "matched", personId: settled.personId ?? known.personId, companyId: settled.companyId ?? known.companyId, by: "answered before" };
  }
  if (opts.strictOnly) return person ? { status: "matched", ...known, by: "known person" } : { status: "none", final: false };

  // 3. What the message itself says.
  // A newsletter or job alert that says nothing about an application is about no application, whatever it links to.
  if (bulk && outcome === "other") {
    return { status: "none", ...known, final: false, unsure: applications.some((gig) => domains.some((d) => domainNamesCompany(d, gig.company))) };
  }
  if (mail) {
    const links = [...linksIn(mail), ...(clues.links ?? [])];
    const hits = onListing(links, gigs);
    if (hits.length === 1 && jobIdentities(...links).size <= MAX_JOB_LINKS) {
      const confirmed = mail.sent || speaksFor(hits[0]!);
      if (confirmed || !mayMove) return matched(hits[0]!.key, LINK, !confirmed);
      found.addGigs(hits, LINK_NOT_ENOUGH);
    }
    found.addGigs(hits.slice(0, MAX_CANDIDATES), "the message links to it");
  }
  if (clues.threadId) {
    const keys = gigKeysForMailThread(clues.account, clues.threadId, { db });
    if (keys.length === 1 && byKey.has(keys[0]!)) return matched(keys[0]!, "same mail thread");
    found.addGigs(keys.flatMap((key) => byKey.get(key) ?? []), "mail in this thread was linked to it");
  }
  const { company, title } = clues.about ?? {};
  if (company && title) {
    const hits = applications.filter((gig) => sameCompanyRole({ company, role: title }, { company: gig.company, role: gig.title }));
    if (hits.length === 1) return matched(hits[0]!.key, "company and title from Cardea");
    found.addGigs(hits, "same company and title");
  }
  const roles = mail ? namedRoles(mail) : [];
  const fitsRoles = (gig: StoredGig) => roles.every((role) => sameCompanyRole(role, { company: gig.company, role: gig.title }));
  if (roles.length > 0) {
    const hits = applications.filter(fitsRoles);
    const backed = hits.filter(speaksFor);
    if (backed.length === 1 && hits.length === 1) return matched(hits[0]!.key, "company and title in the message");
    found.addGigs(hits, backed.length ? "the message names it" : "the message names it, but the sender is not known to speak for the company");
  }

  // 4. Who it is with: jobs tied to the person, and jobs at the company the sender's address belongs to.
  const companies = listCompanies({ db }).filter((c) => domains.some((d) =>
    (c.domain && (d === c.domain.toLowerCase() || d.endsWith(`.${c.domain.toLowerCase()}`))) || domainNamesCompany(d, c.name)));
  const companyKeys = new Set(companies.map((c) => canonicalCompanyKey(c.name)));
  const reasons = new Map<string, string>();
  const byLink = new Set<string>();
  // A company's automatic mail that says nothing about an application (a sign-in notice, a receipt) is about the company only.
  const aboutNoJob = outcome === "other" && isAutomatedSender(mail?.sender) && !clues.attendees;
  if (!aboutNoJob) for (const key of personGigs) if (applied.has(key)) reasons.set(key, `${person!.name} is linked to it`);
  if (clues.personKey && !aboutNoJob) {
    const sure = new Set(gigKeysForCardeaPerson(clues.personKey, { db, exceptEnding: LINK_ALONE }));
    for (const key of gigKeysForCardeaPerson(clues.personKey, { db })) {
      const gig = byKey.get(key);
      if (!gig || reasons.has(key)) continue;
      const linkAlone = !sure.has(key) && !speaksFor(gig);
      if (linkAlone) byLink.add(key);
      if (!linkAlone || !mayMove) reasons.set(key, "earlier messages with this person were about it");
      else found.addGigs([gig], LINK_NOT_ENOUGH);
    }
  }
  for (const gig of aboutNoJob ? [] : applications) {
    if (reasons.has(gig.key)) continue;
    if (companyKeys.has(canonicalCompanyKey(gig.company)) || domains.some((d) => domainNamesCompany(d, gig.company))) reasons.set(gig.key, "the sender writes from this company's address");
    else if (company && canonicalCompanyKey(company) === canonicalCompanyKey(gig.company)) reasons.set(gig.key, "Cardea says it is about this company");
  }
  const personAnswer = clues.conversationKeys.length === 0 && clues.personKey
    ? listCardeaQuestions({ conversationKeys: [clues.personKey] }, { db }).filter((q) => q.answer).at(-1) : undefined;
  if (personAnswer?.answer === "linked" && found.size === 0) {
    const { gigKey, personId, companyId } = personAnswer;
    return { status: "matched", ...known, ...(gigKey ? { gigKey } : {}), ...(personId !== undefined ? { personId } : {}), ...(companyId !== undefined ? { companyId } : {}), by: "answered before for this person" };
  }
  if (reasons.size === 1 && found.size === 0 && !bulk) {
    const only = byKey.get([...reasons.keys()][0]!)!;
    const otherRole = roles.length > 0 ? !fitsRoles(only)
      : title !== undefined && !sameCompanyRole({ company: company ?? only.company, role: title }, { company: only.company, role: only.title });
    if (!otherRole) return matched(only.key, reasons.get(only.key)!, byLink.has(only.key));
    reasons.set(only.key, `${reasons.get(only.key)}, but another role is named`);
  }
  for (const [key, reason] of reasons) found.addGigs([byKey.get(key)!], reason);

  // 5. Claims and names alone: worth asking about, never enough.
  const employer = clues.person?.employer;
  if (employer && !person) {
    found.addGigs(applications.filter((gig) => canonicalCompanyKey(gig.company) === canonicalCompanyKey(employer)), "the sender says they work there");
  }
  if (!person && clues.person?.name) {
    const name = clues.person.name.trim().toLowerCase();
    for (const p of listPeople({}, { db })) {
      if (p.name.trim().toLowerCase() !== name) continue;
      const theirs = p.applications.flatMap((a) => (applied.has(a.gigKey) ? byKey.get(a.gigKey) ?? [] : []));
      if (theirs.length) found.addGigs(theirs, `${p.name} is linked to it, and this sender has the same name`);
      else found.add(`person:${p.id}`, p.company ? `${p.name} (${p.company.name})` : p.name, "same name, but not an address on file");
    }
  }

  if (found.size > 0) {
    if (personAnswer?.answer === "none") {
      const offered = new Set(personAnswer.candidates.map((c) => c.ref));
      if (found.list().every((c) => offered.has(c.ref))) return { status: "none", ...known, final: true };
    }
    return couldBe();
  }
  if (person) return { status: "matched", ...known, by: "known person" };
  // Such mail may still be word on an application there that the classifier did not recognise.
  if (aboutNoJob && companies.length !== 1 && applications.some((gig) => domains.some((d) => domainNamesCompany(d, gig.company)))) {
    return { status: "none", final: false, unsure: true };
  }
  if (companies.length === 1) return { status: "matched", companyId: companies[0]!.id, by: "company address" };
  return { status: "none", final: personAnswer?.answer === "none" };
}

/** Turns an answer (`gig:<key>`, `person:<id>`, `company:<id>`) into what it names. */
export function targetFromRef(ref: string, db: DatabaseSync): CardeaTarget {
  const [kind, value] = [ref.slice(0, ref.indexOf(":")), ref.slice(ref.indexOf(":") + 1)];
  if (kind === "gig") {
    const gigKey = resolveGigKey(value, { db });
    if (!getGig(gigKey, { db })) throw new Error("No such job on file.");
    return { gigKey };
  }
  if (kind === "person") {
    const person = getPerson(Number(value), { db });
    if (!person) throw new Error("No such person on file.");
    return { personId: person.id, ...(person.company ? { companyId: person.company.id } : {}) };
  }
  const company = kind === "company" ? getCompany({ id: Number(value) }, { db }) : undefined;
  if (!company) throw new Error("Answer with gig:<key>, person:<id>, company:<id> or none.");
  return { companyId: company.id };
}
