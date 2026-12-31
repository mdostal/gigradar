// The day's fresh reasons to write (PANT-4817): hiring posts and jobs GigRadar
// already has, and signals from a provider. News and people's own posts come in
// through record_events. Reads only: nothing here costs credits or contacts anybody.
import { readRawConfig } from "../config/save.js";
import { HiringPostsSchema } from "../config/hiring-posts.js";
import { companyMemoryKey, getCompany, getPerson, linkedinProfileHandle, listPeople, upsertPerson } from "../store/people.js";
import { listGigs } from "../store/gigs.js";
import { listHiringPosts } from "../store/hiring-posts.js";
import { addPersonName, claimPickDay, eventPeople, isRealDay, listEventsOf, nowOf, openTwoToday, pickedDay, recordEvents, type EventInput, type EventPerson } from "../store/two-today.js";
import { peopleByProfile } from "./check.js";
import { followUps, pickToday, type PickResult } from "./flow.js";
import type { SignalProvider } from "./provider.js";
import { bestOffer, mentions } from "./rank.js";
import type { TwoContext } from "./room.js";
import { addDays, isWorkingDay, localDay } from "./working-days.js";
import { utcToZonedTime } from "../apply/zoned-time.js";

/** Companies per run whose people are asked for, so one run stays short. */
const COMPANIES_PER_RUN = 10;
const PEOPLE_PER_COMPANY = 60;
const PICK_FROM_HOUR = 7;

export interface PersonInput { name: string; role?: string | null; profileUrl?: string | null; why?: string; author?: boolean; sharedConnection?: string | null }

/**
 * Keeps a person a source names, and returns their id. A source fills what is
 * empty and never replaces what is saved; another name it uses is kept beside
 * the saved one, so the check still finds an earlier conversation. Null when
 * the record can't be matched safely.
 */
export function keepPerson(person: PersonInput, company: string, ctx: TwoContext): number | null {
  const linkedin = person.profileUrl && /linkedin\.com\/(?:in|pub)\//i.test(person.profileUrl) ? person.profileUrl : null;
  const db = openTwoToday(ctx);
  const known = linkedin ? peopleByProfile(linkedin, db)[0] : undefined;
  const now = nowOf(ctx);
  try {
    if (known !== undefined) {
      const saved = getPerson(known, { db })!;
      upsertPerson({ id: known, ...(person.role && !saved.role ? { role: person.role } : {}), ...(saved.company ? {} : { company: { name: company } }) }, { db, now });
      if (person.name.trim() && person.name.trim() !== saved.name) addPersonName(known, person.name, { db });
      return known;
    }
    const saved = upsertPerson({
      name: person.name, company: { name: company }, ...(linkedin ? { handles: [{ channel: "linkedin", handle: linkedinProfileHandle(linkedin) }] } : {}),
    }, { db, now });
    if (person.role && !saved.role) upsertPerson({ id: saved.id, role: person.role }, { db, now });
    return saved.id;
  } catch {
    return known ?? null;
  }
}

const eventPerson = (person: PersonInput, company: string, ctx: TwoContext): EventPerson[] => {
  const personId = keepPerson(person, company, ctx);
  return personId === null ? [] : [{ personId, why: person.why ?? "", author: person.author ?? false, sharedConnection: person.sharedConnection ?? null }];
};

/** The sentences of a job text that carry an offer's words, exactly as written. */
function sentencesWith(text: string, words: readonly string[]): string {
  return (text.match(/[^.!?\n]+[.!?]?/g) ?? []).map((line) => line.trim()).filter((line) => line && words.some((word) => mentions(line, word))).slice(0, 3).join("\n");
}

const dayOf = (value: string | null | undefined, zone: string): string | null => {
  if (!value) return null;
  if (isRealDay(value)) return value;
  return Number.isNaN(Date.parse(value)) ? null : localDay(new Date(value).toISOString(), zone);
};

/** Hiring posts and open jobs that fit something the owner offers. */
export function collectLocal(ctx: TwoContext): number {
  const db = openTwoToday(ctx);
  const now = nowOf(ctx);
  const today = localDay(now, ctx.zone);
  const from = addDays(today, -ctx.settings.maxAgeDays);
  const fresh = (day: string | null): day is string => day !== null && day >= from && day <= today;
  const events: EventInput[] = [];

  const posts = listHiringPosts({}, { db, now, settings: HiringPostsSchema.parse(readRawConfig().hiringPosts ?? {}) });
  for (const post of [...(posts.toResearch ?? []), ...(posts.ranked ?? [])]) {
    const day = dayOf(post.postedAt, ctx.zone);
    if (post.state !== "open" || !fresh(day) || !post.company || !bestOffer(post.text, ctx.settings.offers)) continue;
    const first = post.text.split("\n").map((line) => line.trim()).find(Boolean) ?? post.text;
    events.push({
      company: post.company, kind: "hiring", headline: first, quote: post.text, sourceUrl: post.link, sourceName: post.platform, occurredOn: day, provider: "hiring-posts", externalRef: String(post.id),
      people: post.author ? eventPerson({ name: post.author, role: post.headline, profileUrl: post.profileLink, author: true }, post.company, ctx) : [],
    });
  }
  for (const gig of listGigs({ unavailable: false }, { db })) {
    const day = dayOf(gig.postedAt, ctx.zone);
    if (!gig.company || gig.status === "ignored" || gig.status === "archived" || gig.closed || !fresh(day)) continue;
    const fit = bestOffer(`${gig.title}\n${gig.description ?? ""}`, ctx.settings.offers);
    if (!fit) continue;
    events.push({
      company: gig.company, kind: "hiring", headline: gig.title, quote: [gig.title, sentencesWith(gig.description ?? "", fit.words)].filter(Boolean).join("\n"),
      sourceUrl: gig.url, sourceName: gig.sourceId, occurredOn: day, provider: "jobs", externalRef: gig.key,
    });
  }
  return recordEvents(events, { db, now }).filter((event) => event.created).length;
}

/** Signals from a provider, and the people of the companies that need one. */
export async function collectFrom(provider: SignalProvider, ctx: TwoContext): Promise<number> {
  const db = openTwoToday(ctx);
  const opts = { db, now: nowOf(ctx) };
  const signals = (await provider.signals()).filter((signal) => signal.company.trim() && signal.headline.trim() && signal.quote.trim());
  const stored = recordEvents(signals.map((signal) => ({
    company: signal.company, kind: signal.kind, headline: signal.headline, quote: signal.quote, sourceUrl: signal.sourceUrl, sourceName: provider.label, occurredOn: signal.occurredOn,
    provider: provider.id, externalRef: signal.ref,
  })), opts);

  const today = localDay(opts.now, ctx.zone);
  const asked = new Set<string>();
  let failed: unknown;
  for (const event of listEventsOf(stored.filter((row) => row.usable).map((row) => row.id), opts)) {
    if (asked.size >= COMPANIES_PER_RUN) break;
    const key = companyMemoryKey(event.company);
    if (asked.has(key) || event.occurredOn! < addDays(today, -ctx.settings.maxAgeDays) || !bestOffer(`${event.headline}\n${event.quote}`, ctx.settings.offers)) continue;
    const known = getCompany({ name: event.company }, opts);
    if (eventPeople(event.id, opts).length > 0 || (known && listPeople({ companyId: known.id }, opts).some((person) => person.role))) continue;
    asked.add(key);
    let people: Awaited<ReturnType<SignalProvider["people"]>>;
    try {
      people = (await provider.people(event.company)).slice(0, PEOPLE_PER_COMPANY);
    } catch (error) {
      failed ??= error;
      continue;
    }
    recordEvents([{
      company: event.company, kind: event.kind, headline: event.headline, quote: event.quote, sourceUrl: event.sourceUrl, sourceName: event.sourceName, occurredOn: event.occurredOn, provider: provider.id,
      people: people.flatMap((person) => eventPerson({ ...person, why: person.reportsTo ? `reports to ${person.reportsTo}` : "" }, event.company, ctx)),
    }], opts);
  }
  // One company that fails does not keep the others from theirs, and is still named.
  if (failed !== undefined) throw failed;
  return stored.filter((row) => row.created).length;
}

export interface DayResult extends PickResult { collected: number; problems: string[] }

/** Collects, then picks. A provider that fails is named and does not stop the day. */
export async function runDay(ctx: TwoContext, providers: ReadonlyArray<(work: (provider: SignalProvider) => Promise<number>) => Promise<number | null>> = []): Promise<DayResult> {
  const problems: string[] = [];
  let collected = collectLocal(ctx);
  for (const open of providers) {
    try {
      collected += (await open((provider) => collectFrom(provider, ctx))) ?? 0;
    } catch (error) {
      problems.push(error instanceof Error ? error.message : "A source did not answer.");
    }
  }
  return { ...pickToday(ctx), collected, problems };
}

/** The scheduler's minute: follow-ups always, the pick once on a working day when it is switched on. */
export async function runDueTwoToday(ctx: TwoContext, providers: Parameters<typeof runDay>[1] = []): Promise<ReturnType<typeof followUps> & { day: DayResult | null }> {
  const follow = followUps(ctx);
  const now = nowOf(ctx);
  const today = localDay(now, ctx.zone);
  const hour = Number(utcToZonedTime(now, ctx.zone).slice(11, 13));
  const due = ctx.settings.enabled && ctx.settings.offers.length > 0 && isWorkingDay(today, ctx.settings.holidays) && hour >= PICK_FROM_HOUR && !pickedDay(today, ctx);
  if (!due) return { ...follow, day: null };
  const day = await runDay(ctx, providers);
  claimPickDay(today, ctx);
  return { ...follow, day };
}
