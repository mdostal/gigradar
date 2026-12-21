import { companyOccupancy, employerKind } from "../store/company-occupancy.js";
import type { CompanyApplyCap, Config } from "../types.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { activeCompanyHolds, countCompanyRollingApplications, DAY_MS } from "../store/company-policies.js";
import { canonicalCompanyKey } from "./dedupe.js";

type Cap = CompanyApplyCap & { source: "default" | "preset" | "config" | "manual" | "research" | "email-detected" };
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
  const cap: Cap | null = exemption ? null : listCompanyCaps(config, opts).get(companyKey)
    ?? (fallback ? { ...fallback, source: "default", note: "your default" } : null);
  const activeHold = companyKey ? activeCompanyHolds({ ...opts, now }, companyKey)[0] ?? null : null;
  const count = cap ? countCompanyRollingApplications(companyKey, cap.windowDays, now, {
    ...opts, occupancy: opts.occupancy ?? companyOccupancy(db, companyKey, now, config.apply?.stuckSlotHoldHours),
  }) : null;
  const used = count?.used ?? 0;
  const remaining = cap ? Math.max(0, cap.maxApplications - used) : null;
  let nextAvailableAt = activeHold?.holdUntil ?? null;
  if (cap && count && remaining === 0) {
    // Over budget after an import or policy change? Several submissions may need to expire.
    const release = count.timestamps[used - cap.maxApplications];
    // Reservations have no guaranteed expiry. Recheck shortly without granting a slot.
    const retry = release && !count.inFlight ? Date.parse(release) + cap.windowDays * DAY_MS : Date.parse(now) + 60_000;
    nextAvailableAt = new Date(Math.max(retry, nextAvailableAt ? Date.parse(nextAvailableAt) : 0)).toISOString();
  }
  const sent = cap && count ? count.timestamps[count.timestamps.length - cap.maxApplications] : undefined;
  const capReason = sent && cap
    ? `held: this employer's cap is used by an application sent ${sent.slice(0, 10)}; frees ${new Date(Date.parse(sent) + cap.windowDays * DAY_MS).toISOString().slice(0, 10)}`
    : "held: this employer's remaining slots are reserved";
  const reason = activeHold ? `Company hold for ${companyKey}: ${activeHold.reason}`
    : remaining === 0 ? capReason : null;
  return { allowed: !reason, companyKey, cap, used, remaining, activeHold, nextAvailableAt, reason, exemption,
    capReason: remaining === 0 ? capReason : null };
}
