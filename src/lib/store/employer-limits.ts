import { canonicalCompanyKey } from "../apply/dedupe.js";
import { resetCompanyDeferrals } from "./company-policies.js";
import { getDb, withTransaction } from "./db.js";
import { NOTICE_TEXT_MAX } from "./platform-limits.js";

type Db = ReturnType<typeof getDb>;

export function activeEmployerLimits(db: Db, companyKey: string) {
  return db.prepare(`SELECT id AS observationId, max_applications AS maxApplications, window_days AS windowDays
    FROM employer_limit_observations WHERE company_key=? AND cleared_at IS NULL`).all(companyKey) as
    { observationId: number; maxApplications: number; windowDays: number }[];
}

export function listEmployerLimits(includeInactive = false, db = getDb()) {
  return db.prepare(`SELECT id AS observationId, company_key AS companyKey, max_applications AS maxApplications,
    window_days AS windowDays, notice_text, recorded_at AS recordedAt, cleared_at AS clearedAt, clear_reason AS clearReason
    FROM employer_limit_observations WHERE cleared_at IS NULL OR ? ORDER BY id DESC`).all(Number(includeInactive))
    .map(({ notice_text, ...row }) => ({ ...row, thirdPartyText: { source: "employer notice", text: notice_text } }));
}

export function recordEmployerLimit(input: { company: string; maxApplications: number; windowDays: number; noticeText: string },
  db = getDb()) {
  const key = canonicalCompanyKey(input.company);
  const text = input.noticeText.trim().slice(0, NOTICE_TEXT_MAX);
  if (!key || !text) throw new Error("Employer and notice text are required.");
  if (!Number.isInteger(input.maxApplications) || !Number.isInteger(input.windowDays)) throw new Error("Use whole numbers.");
  const now = new Date().toISOString();
  return withTransaction(db, () => {
    db.prepare(`UPDATE employer_limit_observations SET cleared_at=?, clear_reason='Superseded by a newer notice'
      WHERE company_key=? AND window_days=? AND cleared_at IS NULL`).run(now, key, input.windowDays);
    db.prepare(`INSERT INTO employer_limit_observations(company_key,max_applications,window_days,notice_text,recorded_at)
      VALUES (?,?,?,?,?)`).run(key, input.maxApplications, input.windowDays, text, now);
    resetCompanyDeferrals(db, key);
    return { accepted: true, observation: listEmployerLimits(false, db)[0] };
  });
}

export function clearEmployerLimit(id: number, reason: string, db = getDb()) {
  if (!reason.trim()) throw new Error("A reason is required.");
  return withTransaction(db, () => {
    const row = db.prepare(`UPDATE employer_limit_observations SET cleared_at=?, clear_reason=?
      WHERE id=? AND cleared_at IS NULL RETURNING company_key`).get(new Date().toISOString(), reason.trim(), id);
    if (!row) throw new Error("No active employer limit with that ID.");
    resetCompanyDeferrals(db, String(row.company_key));
    return { observationId: id, cleared: true };
  });
}
