import { incidentMarks as scamMarks } from "../store/incident-log.js";
import { canonicalCompanyKey } from "../apply/dedupe.js";
import { ScamScreenSchema } from "../config/scam-screen.js";
import { getDb } from "../store/db.js";
import { getGig, type DbOption } from "../store/gigs.js";
import type { Config, Gig } from "../types.js";

export { scamMarks };

/** knownScam() for many gigs: the marks are read once, now. */
export function scamCheck(opts: DbOption) {
  const marks = scamMarks(opts).map(m => ({ ...m, companyKey: canonicalCompanyKey(m.company) }));
  return (company?: string, sender = "", gigKey?: string | null) => {
    if (!marks.length) return false;
    const key = canonicalCompanyKey(company);
    const address = (sender.match(/<([^>]+)>/)?.[1] ?? sender).trim().toLowerCase();
    return marks.some(m =>
      (key && m.companyKey === key) ||
      (gigKey && m.gigKey === gigKey) ||
      (address && (address === m.handle || (m.domain && address.endsWith("@" + m.domain.toLowerCase())) ||
        address === m.person?.toLowerCase())));
  };
}

export function knownScam(opts: DbOption, company?: string, sender = "", gigKey?: string | null) {
  return scamCheck(opts)(company, sender, gigKey);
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
