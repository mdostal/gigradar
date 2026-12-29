import { activeEmployerLimits } from "../store/employer-limits.js";
import { companyOccupancy, employerKind } from "../store/company-occupancy.js";
import type { CompanyApplyCap, Config } from "../types.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { activeCompanyHolds, countCompanyRollingApplications, DAY_MS } from "../store/company-policies.js";
import { canonicalCompanyKey } from "./dedupe.js";

type Cap = CompanyApplyCap & { source: "employer" | "default" | "preset" | "config" | "manual" | "research" | "email-detected" };
type ConfigSource = Pick<Config, "apply">;
const reported = "Suggested budget from #433. Confirm the current limit with the employer.";
export const DEFAULT_COMPANY_APPLY_CAPS: Record<string, Cap> = {
  coinbase: { source: "preset", maxApplications: 4, windowDays: 30, sourceUrl: "https://www.coinbase.com/careers/positions", note: reported },
  google: { source: "preset", maxApplications: 3, windowDays: 30, sourceUrl: "https://support.google.com/googlecareers/answer/6095391" },
  meta: { source: "preset", maxApplications: 3, windowDays: 90, sourceUrl: "https://www.metacareers.com/", note: reported },
  amazon: { source: "preset", maxApplications: 4, windowDays: 90, sourceUrl: "https://www.amazon.jobs/", note: reported },
  stripe: { source: "preset", maxApplications: 3, windowDays: 90, sourceUrl: "https://stripe.com/careers", note: reported },
};

export function listCompanyCaps(config: ConfigSource, opts: DbOption = {}) {
  const caps = new Map<string, Cap>(config.apply?.useBuiltInCompanyCaps === false ? [] : Object.entries(DEFAULT_COMPANY_APPLY_CAPS));
  const rows = (opts.db ?? getDb()).prepare("SELECT * FROM company_apply_policies").all();
  for (const row of rows) {
    caps.set(String(row.company_key), {
      source: row.source as Cap["source"], maxApplications: Number(row.max_applications), windowDays: Number(row.window_days),
      cooldownDays: Number(row.cooldown_days) || undefined, note: row.evidence ? String(row.evidence) : undefined,
      sourceUrl: row.source_url ? String(row.source_url) : undefined,
    });
  }
  for (const [company, cap] of Object.entries(config.apply?.companyCaps ?? {})) {
    caps.set(canonicalCompanyKey(company), { ...cap, source: "config" });
  }
  return caps;
}

export function evaluateCompanyCap(company: string | null | undefined, config: ConfigSource,
  opts: DbOption & { now?: string; excludeGigKey?: string; occupancy?: ReturnType<typeof companyOccupancy> } = {}) {
  const companyKey = canonicalCompanyKey(company);
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const db = opts.db ?? getDb();
  const exemption = !companyKey ? "not capped: employer unknown"
    : employerKind(db, companyKey) === "agency" ? "not capped: agency posting, client unknown" : null;
  const fallback = config.apply?.defaultCompanyCap;
  const policy: Cap | null = exemption ? null : listCompanyCaps(config, opts).get(companyKey)
    ?? (fallback ? { ...fallback, source: "default", note: "your default" } : null);
  const activeHold = companyKey ? activeCompanyHolds({ ...opts, now }, companyKey)[0] ?? null : null;
  const caps: Cap[] = policy ? [policy] : [];
  if (!exemption) {
    for (const notice of activeEmployerLimits(db, companyKey)) caps.push({ ...notice, source: "employer" });
  }
  const occupancy = caps.length ? opts.occupancy ?? companyOccupancy(db, companyKey, now, config.apply?.stuckSlotHoldHours) : undefined;
  // A lower daily allowance need not be the tighter constraint over a longer window.
  // Rank by slots left, then by the last blocking window to reopen.
  const scoped = caps.map(cap => {
    const count = countCompanyRollingApplications(companyKey, cap.windowDays, now, { ...opts, occupancy });
    const remaining = Math.max(0, cap.maxApplications - count.used);
    // Imports can put us over budget. Even if every reservation drops, enough
    // dated submissions must expire before another application can go out.
    const sent = count.timestamps[count.timestamps.length - cap.maxApplications];
    const retry = remaining ? 0 : sent ? Date.parse(sent) + cap.windowDays * DAY_MS : Date.parse(now) + 60_000;
    return { cap, count, remaining, retry };
  }).sort((a, b) => a.remaining - b.remaining || b.retry - a.retry)[0];
  const cap = scoped?.cap ?? null;
  const count = scoped?.count;
  const used = count?.used ?? 0;
  const remaining = scoped?.remaining ?? null;
  const retry = Math.max(scoped?.retry ?? 0, activeHold ? Date.parse(activeHold.holdUntil) : 0);
  const nextAvailableAt = retry ? new Date(retry).toISOString() : null;
  const sent = cap && count ? count.timestamps[count.timestamps.length - cap.maxApplications] : undefined;
  const capReason = sent && cap
    ? `held: this employer's cap is used by an application sent ${sent.slice(0, 10)}; frees ${new Date(Date.parse(sent) + cap.windowDays * DAY_MS).toISOString().slice(0, 10)}`
    : "held: this employer's remaining slots are reserved";
  const reason = activeHold ? `Company hold for ${companyKey}: ${activeHold.reason}`
    : remaining === 0 ? capReason : null;
  return { allowed: !reason, companyKey, cap, used, remaining, activeHold, nextAvailableAt, reason, exemption,
    capReason: remaining === 0 ? capReason : null };
}
