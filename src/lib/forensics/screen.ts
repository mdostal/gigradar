import { incidentMarks as scamMarks } from "../store/incident-log.js";
import { canonicalCompanyKey } from "../apply/dedupe.js";
import { mailboxAddress } from "../outbound/recipient.js";
import { ScamScreenSchema } from "../config/scam-screen.js";
import { getDb } from "../store/db.js";
import { getGig, type DbOption } from "../store/gigs.js";
import { linkedinProfileHandle } from "../store/people.js";
import type { Config, Gig } from "../types.js";
import { atDomain, plainLetters, sameMailbox } from "./same-person.js";

export { scamMarks };

const companyKeyOf = (company?: string | null) => canonicalCompanyKey(plainLetters(company ?? ""));
const profileOf = (address: string) => plainLetters(linkedinProfileHandle(address));

/**
 * Who a sender or recipient could be. One mail address counts alone, as it is
 * the one that is written to. If there isn't exactly one, every address in the
 * text counts, so that a mark can't hide behind a neutral one.
 */
function identities(sender: string): string[] {
  const address = mailboxAddress(sender);
  if (address) return [address];
  const inside = [...sender.matchAll(/(?<=<)[^<>]+(?=>)/g), ...sender.matchAll(/[^\s<>,;:"()]+@[^\s<>,;:"()]+/g)].map(([text]) => text);
  return [sender, ...inside].map((text) => text.trim().toLowerCase()).filter(Boolean);
}

/** knownScam() for many gigs: the marks are read once, now. */
export function scamCheck(opts: DbOption) {
  const marks = scamMarks(opts).map(({ company, domain, gigKey, handle, person }) => ({
    companyKey: companyKeyOf(company), domain, gigKey, profile: profileOf(handle ?? ""), name: plainLetters(person?.trim() ?? ""),
    written: [handle, person].map((text) => text?.trim().toLowerCase()).filter((text): text is string => Boolean(text)),
  }));
  return (company?: string, sender = "", gigKey?: string | null) => {
    if (!marks.length) return false;
    const key = companyKeyOf(company);
    const who = identities(sender).map((address) => ({ address, profile: profileOf(address), name: plainLetters(address) }));
    return marks.some((m) =>
      (key && m.companyKey === key) ||
      (gigKey && m.gigKey === gigKey) ||
      who.some(({ address, profile, name }) => m.written.some((marked) => sameMailbox(address, marked)) || (m.domain && atDomain(address, m.domain)) ||
        // One LinkedIn profile has many spellings: a slash at the end, a query, another subdomain.
        (profile && profile === m.profile) || (name && name === m.name)));
  };
}

export function knownScam(opts: DbOption, company?: string, sender = "", gigKey?: string | null) {
  return scamCheck(opts)(company, sender, gigKey);
}

type MailThread = { account: string; threadId: string };
type BoardThread = { boardThreadId: string };

function likelyScamThread(opts: DbOption, { account, threadId }: MailThread): boolean {
  return Boolean((opts.db ?? getDb()).prepare("SELECT 1 FROM inbox_followups WHERE mailbox=? COLLATE NOCASE AND thread_id=? AND recruiter_label='likely-scam'").get(account, threadId));
}

/** Who a message is about: every company and gig that was named for it. */
export interface MessageAbout { companies: string[]; gigKeys: string[] }

/** The whole scam check for a message to `people`, the same when it is filed and when it is released (PANT-3743). */
export function blockedMessage(opts: DbOption, people: string[], { companies, gigKeys }: MessageAbout, thread?: MailThread | BoardThread): boolean {
  if (thread && ("boardThreadId" in thread
    ? (opts.db ?? getDb()).prepare("SELECT 1 FROM board_message_threads WHERE thread_id=? AND recruiter_label='likely-scam'").get(thread.boardThreadId)
    : likelyScamThread(opts, thread))) return true;
  const isScam = scamCheck(opts);
  return people.some((person) => isScam(undefined, person)) || companies.some((company) => isScam(company))
    || gigKeys.some((key) => isScam(getGig(key, opts)?.company, "", key));
}

export function blockedReply(opts: DbOption, sender: string, key?: string | null, mail?: MailThread) {
  if (mail && likelyScamThread(opts, mail)) return true;
  return knownScam(opts, key ? getGig(key, opts)?.company : undefined, sender, key);
}

export function postingHold(gig: Gig & { key?: string }, config: Pick<Config,"scamScreen">, opts: DbOption = {}) {
  if (knownScam(opts, gig.company, "", gig.key)) return "Scam in people memory. Do not apply or reply.";
  const c = ScamScreenSchema.parse(config.scamScreen ?? {});
  const raw = (gig.raw ?? {}) as Record<string,unknown>;
  const text = gig.description ?? "";
  const matches = (pattern: string, value = text) => new RegExp(pattern,"i").test(value);
  const risks = {
    missingPresence: !raw.companyDomain && !raw.companyUrl && !raw.companyPage,
    genericName: matches(c.generic, gig.company ?? ""),
    noExperience: matches(c.beginner),
    sensitive: matches(c.danger),
    vagueExecutive: matches(c.executive, gig.title) && ((!gig.rate && !matches(c.pay)) || !matches(c.scope)),
    youngPoster: typeof raw.posterAgeDays === "number" && raw.posterAgeDays < c.posterDays,
  };
  const signals = (Object.keys(risks) as (keyof typeof risks)[]).filter(k => risks[k] && c[k]);
  const score = signals.reduce((sum,k) => sum + c[k],0);
  return score >= c.parkAt ? 'Review possible scam (' + score + '): ' + signals.join(", ") : undefined;
}
