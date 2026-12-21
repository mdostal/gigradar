import { canonicalCompanyKey } from "../apply/dedupe.js";
import type { CompanyApplyCap } from "../types.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const DAY_MS = 86_400_000;
type Source = "manual" | "email-detected" | "research";
type Options = DbOption & { now?: string };

export function setCompanyCap(company: string, cap: CompanyApplyCap, source: Source, opts: Options = {}) {
  const key = canonicalCompanyKey(company);
  if (!key) throw new Error("Missing employer name");
  const db = opts.db ?? getDb();
  db.prepare(`INSERT INTO company_apply_policies
    (company_key,company_name,max_applications,window_days,cooldown_days,source,evidence,source_url,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(company_key) DO UPDATE SET
    company_name=excluded.company_name,max_applications=excluded.max_applications,window_days=excluded.window_days,
    cooldown_days=excluded.cooldown_days,source=excluded.source,evidence=excluded.evidence,
    source_url=excluded.source_url,updated_at=excluded.updated_at
    WHERE excluded.source='manual' OR (source='research' AND excluded.source='email-detected')
       OR (source=excluded.source AND updated_at <= excluded.updated_at)`)
    .run(key, company, cap.maxApplications, cap.windowDays, cap.cooldownDays ?? null,
      source, cap.note ?? null, cap.sourceUrl ?? null, opts.now ?? new Date().toISOString());
  return { companyKey: key };
}

export function activeCompanyHolds(opts: Options = {}, key?: string) {
  return (opts.db ?? getDb()).prepare(`SELECT company_key AS companyKey, company_name AS companyName,
    hold_until AS holdUntil, reason, source, evidence FROM company_apply_holds
    WHERE hold_until > ? AND (? IS NULL OR company_key = ?)`)
    .all(opts.now ?? new Date().toISOString(), key ?? null, key ?? null) as
    { companyKey: string; companyName: string; holdUntil: string; reason: string; source: string; evidence: string | null }[];
}

export function countCompanyRollingApplications(companyKey: string, windowDays: number, now: string,
  opts: DbOption & { excludeGigKey?: string; occupancy?: { held: Set<string>; released: Map<string, string> } } = {}) {
  const db = opts.db ?? getDb();
  const cutoff = new Date(Date.parse(now) - windowDays * DAY_MS).toISOString();
  const sent = db.prepare(`SELECT g.company,a.submitted_at FROM applications a JOIN gigs g ON g.key=a.gig_key
    WHERE a.date_known=1 AND a.submitted_at > ? AND a.submitted_at <= ? ORDER BY a.submitted_at`)
    .all(cutoff, now).filter(row => canonicalCompanyKey(String(row.company ?? "")) === companyKey);
  const pending = db.prepare(`SELECT q.gig_key,COALESCE(g.company,q.company) AS company
    FROM apply_queue q LEFT JOIN gigs g ON g.key=q.gig_key
    WHERE q.state='running' OR (q.state='parked' AND q.last_status='filled') OR q.needs_check=1
    UNION SELECT d.gig_key,g.company FROM application_drafts d JOIN gigs g ON g.key=d.gig_key
    WHERE d.status='submitting'`).all();
  const recorded = db.prepare("SELECT 1 FROM applications WHERE gig_key=?");
  const reservations = new Set(pending.filter(row => row.gig_key !== opts.excludeGigKey
    && canonicalCompanyKey(String(row.company ?? "")) === companyKey && !recorded.get(row.gig_key!))
    .map(row => row.gig_key));
  for (const key of opts.occupancy?.held ?? []) if (key !== opts.excludeGigKey) reservations.add(key);
  for (const key of opts.occupancy?.released.keys() ?? []) reservations.delete(key);
  const timestamps = sent.map(row => String(row.submitted_at));
  return { used: sent.length + reservations.size, inFlight: reservations.size, timestamps,
    oldestSubmittedAt: timestamps[0] ?? null };
}

export function deferForCompany(id: number, until: string, opts: Options = {}) {
  const now = opts.now ?? new Date().toISOString();
  (opts.db ?? getDb()).prepare(`UPDATE apply_queue SET state='deferred', not_before=?,
    last_status='company-cap-hold', updated_at=? WHERE id=? AND state IN ('queued','deferred')
    AND (not_before IS NULL OR not_before <= ? OR (last_status='company-cap-hold' AND not_before < ?))`)
    .run(until, now, id, now, until);
}

// Re-evaluate on the next claim. Inbox freezes remain in company_apply_holds.
export function resetCompanyDeferrals(db: NonNullable<DbOption["db"]>, key: string) {
  const release = db.prepare("UPDATE apply_queue SET state='queued',not_before=NULL,last_status=NULL WHERE id=?");
  for (const row of db.prepare(`SELECT q.id,COALESCE(g.company,q.company) AS company FROM apply_queue q
    LEFT JOIN gigs g ON g.key=q.gig_key WHERE q.state='deferred' AND q.last_status='company-cap-hold'`).all()) {
    if (canonicalCompanyKey(String(row.company ?? "")) === key) release.run(row.id!);
  }
}

export function clearCompanyHold(company: string, opts: Options = {}) {
  const db = opts.db ?? getDb();
  const key = canonicalCompanyKey(company);
  return withTransaction(db, () => {
    db.prepare("DELETE FROM company_apply_holds WHERE company_key=?").run(key);
    resetCompanyDeferrals(db, key);
    return { companyKey: key };
  });
}

// Called inside the inbox transaction. A later sweep can contain an older notice.
export function freezeCompany(company: string, notice: { maxApplications?: number; windowDays?: number; cooldownDays?: number },
  evidence: string, receivedAt: number, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const key = canonicalCompanyKey(company);
  if (!key) return;
  const now = new Date(receivedAt).toISOString();
  const { maxApplications, windowDays, cooldownDays } = notice;
  if (maxApplications && windowDays) {
    setCompanyCap(company, { maxApplications, windowDays, cooldownDays, note: evidence }, "email-detected", { db, now });
  }
  const days = Math.max(cooldownDays || 0, windowDays || (cooldownDays ? 0 : 30));
  // Every dated submission through receipt expires no later than receipt + window.
  const until = new Date(receivedAt + days * DAY_MS).toISOString();
  db.prepare("INSERT INTO company_apply_holds (company_key,company_name,hold_until,reason,source,evidence,created_at) " +
    "VALUES (?,?,?,'Application limit notice','email-cap',?,?) ON CONFLICT(company_key) DO UPDATE SET " +
    "hold_until=excluded.hold_until,reason=excluded.reason,source=excluded.source,evidence=excluded.evidence,created_at=excluded.created_at " +
    "WHERE excluded.hold_until > hold_until").run(key, company, until, evidence, now);
  const hold = activeCompanyHolds({ db, now }, key)[0]!;
  const queued = db.prepare("SELECT q.id,COALESCE(g.company,q.company) AS company FROM apply_queue q " +
    "LEFT JOIN gigs g ON g.key=q.gig_key WHERE q.state IN ('queued','deferred')").all();
  for (const row of queued) {
    if (canonicalCompanyKey(String(row.company ?? "")) === key) deferForCompany(Number(row.id), hold.holdUntil, { db, now });
  }
  return hold;
}
