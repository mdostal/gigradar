import { canonicalCompanyKey } from "../apply/dedupe.js";
import { ScamScreenSchema } from "../config/scam-screen.js";
import { getDb } from "../store/db.js";
import { getGig, type DbOption } from "../store/gigs.js";
import type { Config, Gig } from "../types.js";

// A fact is an explicit owner mark. A model verdict or a message mentioning
// scams must never become a permanent block.
export function scamMarks(opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='interactions'").get()) return [];
  return db.prepare(
    "SELECT DISTINCT p.name AS person, c.name AS company, c.domain, h.handle, a.gig_key AS gigKey " +
    "FROM interactions i LEFT JOIN people p ON p.id=i.person_id " +
    "LEFT JOIN companies c ON c.id=coalesce(i.company_id,p.company_id) " +
    "LEFT JOIN people contacts ON contacts.company_id=c.id OR contacts.id=p.id " +
    "LEFT JOIN person_handles h ON h.person_id=contacts.id " +
    "LEFT JOIN person_applications a ON a.person_id=p.id " +
    "WHERE i.kind='fact' AND lower(trim(i.summary))='scam'"
  ).all() as {person:string|null; company:string|null; domain:string|null; handle:string|null; gigKey:string|null}[];
}

export function knownScam(opts: DbOption, company?: string, sender = "", gigKey?: string | null) {
  const key = canonicalCompanyKey(company);
  const address = (sender.match(/<([^>]+)>/)?.[1] ?? sender).trim().toLowerCase();
  return scamMarks(opts).some(m =>
    (key && canonicalCompanyKey(m.company) === key) ||
    (gigKey && m.gigKey === gigKey) ||
    (address && (address === m.handle || (m.domain && address.endsWith("@" + m.domain.toLowerCase())) ||
      address === m.person?.toLowerCase())));
}

export function blockedReply(opts: DbOption, sender: string, key?: string | null, mail?: { account: string; threadId: string }) {
  if (mail && (opts.db ?? getDb()).prepare("SELECT 1 FROM inbox_followups WHERE mailbox=? AND thread_id=? AND recruiter_label='likely-scam'").get(mail.account, mail.threadId)) return true;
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
