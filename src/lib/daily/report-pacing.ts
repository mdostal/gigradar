import { listCompanyCaps } from "../apply/company-caps.js";
import { platformDayWindow, resolveObservedLimit } from "../apply/queue.js";
import type { platformLevelChartModel } from "../metrics/platform-level-chart.js";
import { platformSubmissionTimes } from "../store/apply-attempts.js";
import { listHoldEvents, type StoredHoldEvent } from "../store/apply-hold-events.js";
import { reportObservations } from "../store/platform-limits.js";
import { measurement, type ReportWindow } from "./report-sections.js";

type Chart = ReturnType<typeof platformLevelChartModel>;
type Count = ReturnType<typeof measurement>;
const count = (n?: number | null) => measurement(n ?? 0, n != null);

function employerGroups(events: StoredHoldEvent[], { gigs, db, apply }: ReportWindow, levels: Chart["levels"]) {
  const byKey = new Map(gigs.map(g => [g.key, g]));
  const employers = new Map<string, Map<string, StoredHoldEvent>>();
  for (const e of events) {
    if (!e.employerKey || !e.gigKey || !e.limitType.startsWith("employer-")) continue;
    const roles = employers.get(e.employerKey) ?? new Map<string, StoredHoldEvent>();
    roles.set(e.gigKey, e);
    employers.set(e.employerKey, roles);
  }
  if (!employers.size) return [];
  const caps = listCompanyCaps({ apply }, { db });
  return Array.from(employers, ([employerKey, holds]) => {
    const rows = [...holds.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id - b.id);
    const roles = rows.map(e => {
      const gigKey = e.gigKey!;
      const gig = byKey.get(gigKey);
      const level = levels.find(l => l.id === gig?.priorityLevel);
      return { gigKey, title: gig?.title ?? gigKey, levelLabel: level?.label ?? null, levelId: level?.id ?? null,
        state: e.detail?.startsWith("skipped:") ? "skipped" : "held", reason: e.detail || e.reasonCode };
    });
    const kind = rows.at(-1)!.limitType;
    const policy = caps.get(employerKey);
    const value = kind === "employer-cap" ? policy?.maxApplications ?? apply?.defaultCompanyCap?.maxApplications
      : kind === "employer-open-at-once" ? apply?.companySlots?.defaultMaxOpenPerCompany : null;
    const source = value == null ? null : kind === "employer-cap" ? policy?.source ?? "default" : "config";
    return { employerKey, employerLabel: byKey.get(roles[0]!.gigKey)?.company || employerKey,
      cap: { kind, value: count(value), source,
        days: count(kind === "employer-cap" ? policy?.windowDays ?? apply?.defaultCompanyCap?.windowDays : null) }, roles };
  });
}

function platformRows(w: ReportWindow, platforms: Set<string>, closed: boolean) {
  const { db, apply, asOf } = w;
  const observations = new Map<string, ReturnType<typeof reportObservations>>();
  for (const entry of reportObservations(db, asOf)) {
    const rows = observations.get(entry.platform) ?? [];
    rows.push(entry);
    observations.set(entry.platform, rows);
  }
  const holds = new Map(db.prepare("SELECT platform, until FROM apply_platform_holds WHERE updated_at <= ? AND until > ?")
    .all(asOf, asOf).map(r => [String(r.platform), String(r.until)]));
  const reserved = new Map<string, number>();
  // Reservation state is mutable. Never project today's live slots onto a closed day.
  if (!closed) {
    for (const row of db.prepare(`SELECT platform, count(*) AS n FROM apply_reservations
      WHERE state='live' AND created_at <= ? AND expires_at > ? GROUP BY platform`).all(asOf, asOf)) {
      reserved.set(String(row.platform), Number(row.n));
    }
  }
  for (const key of [...holds.keys(), ...reserved.keys(), ...observations.keys()]) platforms.add(key);
  const opts = { db, now: asOf, through: asOf, readOnly: true };
  return [...platforms].sort().map(platform => {
    const entries = observations.get(platform) ?? [];
    const limit = resolveObservedLimit(platform, { apply }, entries, opts);
    const windows = [];
    if (limit && limit.effectivePerDay !== null) {
      const { since, nextReset } = platformDayWindow(asOf, limit);
      windows.push({ budget: limit.effectivePerDay, used: platformSubmissionTimes(platform, since, opts).length,
        source: limit.source, observationId: limit.observationId, reset: nextReset, window: "day" });
    }
    for (const window of ["week", "month"] as const) {
      const longer = limit?.[window];
      if (longer) windows.push({ budget: longer.limit, used: longer.used, source: "learned",
        observationId: longer.observationId, reset: null, window });
    }
    const binding = windows.sort((a, b) => (a.budget - a.used) - (b.budget - b.used))[0];
    const until = limit?.closedUntil ?? holds.get(platform);
    const left = until ? 0 : binding ? Math.max(0, binding.budget - binding.used - (reserved.get(platform) ?? 0)) : null;
    const state = left === 0 ? "closed" : !binding ? "unknown" : binding.used >= binding.budget * 0.8 ? "near" : "open";
    const owner = Object.hasOwn(apply?.rateLimits ?? {}, platform);
    const budgetFrom = binding?.source === "config" ? "your setting" :
      binding?.source === "learned" && binding.window === "day" && owner ? "learned (lower than yours)" : binding?.source ?? null;
    const evidenceId = limit?.closedByObservationId ?? binding?.observationId;
    const e = entries.find(o => o.id === evidenceId) ??
      (limit?.learnedHigherIgnored ? entries.find(o => o.window === "day" && o.value === limit.learnedHigherIgnored) : undefined);
    return { platform, budgetFrom, budget: count(binding?.budget), used: count(binding?.used), left: count(left),
      state, window: binding?.window ?? null, closedUntil: until ?? (state === "closed" ? binding?.reset : null) ?? null,
      learnedHigherIgnored: count(limit?.learnedHigherIgnored),
      ...(e ? { evidence: { observationId: e.id, foundAt: e.foundAt, kind: e.kind, resetAt: e.resetAt, thirdPartyText: e.thirdPartyText } } : {}) };
  });
}

export function dayPacing(w: ReportWindow, day: string, timezone: string, closed: boolean, sources: string[],
  chart: Chart, applied: Count) {
  const events = listHoldEvents({ localDay: day, timezone }, w).filter(e => e.at <= w.asOf);
  const stop = events.filter(e => !e.limitType.startsWith("employer-") && e.reasonCode !== "level-ceiling"
    && e.detail !== "already reserved").at(-1);
  const target = w.apply?.pacing?.dailyTarget ?? null;
  const byLevel = chart.totals.map((n, i) => ({ levelId: chart.levels[i]?.id ?? null,
    levelLabel: chart.levels[i]?.label ?? "No level", count: measurement(n, applied.known) }));
  const platforms = new Set([...sources, ...Object.keys(w.apply?.rateLimits ?? {}),
    ...events.flatMap(e => e.platform ? [e.platform] : [])]);
  for (const app of w.applications) {
    if (!app.dateKnown || app.submittedAt < w.start || app.submittedAt > w.asOf) continue;
    if (!["", "manual", "browser", "unknown"].includes(app.channel)) platforms.add(app.channel);
  }
  return {
    target: { target, known: target !== null, applied, byLevel,
      overBy: count(target !== null && applied.value !== null ? Math.max(0, applied.value - target) : null),
      stoppedBy: stop ? { limitType: stop.limitType, platform: stop.platform, detail: stop.detail || stop.reasonCode } : null },
    platformLimits: platformRows(w, platforms, closed),
    employerHolds: employerGroups(events, w, chart.levels),
  };
}
