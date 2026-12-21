import { platformRuns } from "../store/platform-runs.js";
import { isValidTimeZone, zonedTimeToUtc } from "../apply/zoned-time.js";
import { displayLevels } from "../config/raw-config-views.js";
import { peekRawConfig } from "../config/save.js";
import { dayPacing } from "../daily/report-pacing.js";
import { dayOutcomes, dayStuck, measurement } from "../daily/report-sections.js";
import { withApplicationDimensions } from "../metrics/application-dimensions.js";
import { platformLevelChartModel } from "../metrics/platform-level-chart.js";
import { getSource } from "../sources/source.js";
import { listApplicationLedger } from "../store/applications.js";
import { applyTally } from "../store/apply-attempts.js";
import { readDailyReportSnapshot, writeDailyReportSnapshot } from "../store/daily-report-snapshots.js";
import { getDb, withTransaction } from "../store/db.js";
import { listGigs, type DbOption } from "../store/gigs.js";
import type { ApplyConfig } from "../types.js";
import { configuredBoards, getBoardHealth, localDay, nextDay } from "./board-health.js";
import { storeBoardHealthReaders } from "./board-visits.js";

type Options = DbOption & { now?: Date; raw?: Record<string, unknown> };

function context(opts: Options) {
  const raw = opts.raw ?? peekRawConfig();
  const zone = (raw.profile as { timezone?: string } | undefined)?.timezone;
  const timezone = zone && isValidTimeZone(zone) ? zone : "UTC";
  const now = opts.now ?? new Date();
  return { raw, timezone, now, today: localDay(now, timezone), db: opts.db ?? getDb() };
}

function compose(day: string, { raw, timezone, now, today, db }: ReturnType<typeof context>) {
  const start = zonedTimeToUtc(day + "T00:00", timezone);
  const end = zonedTimeToUtc(nextDay(day) + "T00:00", timezone);
  const closed = day < today;
  const asOf = closed ? new Date(Date.parse(end) - 1).toISOString() : now.toISOString();
  const sources = Array.isArray(raw.sources) ? raw.sources.filter(s => typeof s?.id === "string" && s.enabled === true) : [];
  const readers = storeBoardHealthReaders({ levels: displayLevels(raw), db, now: asOf });
  const history = db.prepare("SELECT min(ran_at) AS first FROM source_runs").get()?.first;
  const beforeHistory = closed && (!history || String(history) >= end);
  const boards = getBoardHealth(day, {
    now: closed ? end : asOf, timeZone: timezone, schedule: typeof raw.schedule === "string" ? raw.schedule : undefined,
    boards: configuredBoards(sources, id => getSource(id)?.auth),
    readers: beforeHistory ? { ...readers, hasAnyRun: () => false } : readers,
  });
  const w = { db, start, end, asOf, apply: raw.apply as ApplyConfig | undefined,
    gigs: listGigs({}, { db }), applications: listApplicationLedger({ db }) };
  const applied = platformLevelChartModel({
    levels: displayLevels(raw), rows: withApplicationDimensions(w.applications, w.gigs), groupBy: "applied-on",
    range: { from: day, to: day }, day, timeZone: timezone,
  });
  const tally = applyTally({ sinceIso: start, untilIso: end }, { db });
  const outcomes = dayOutcomes(w);
  const stuck = dayStuck(w);
  const summary = {
    applied: measurement(applied.totalApplications, !beforeHistory || applied.totalApplications > 0),
    stuck: beforeHistory && !stuck.open.value ? measurement(0, false) : stuck.open,
    replies: outcomes.replies, interviews: outcomes.interviews,
  };
  return {
    day, timezone, start, end, asOf, state: closed ? "closed" as const : "in-progress" as const,
    platformInboxes: platformRuns(day, { db }),
    reconstructed: closed, addedAfterClose: [] as string[], summary, applied, boards, stuck, outcomes,
    tally: tally.map(r => ({ ...r, count: measurement(r.count) })), ...dayPacing(w, day, timezone, closed, boards.boards.map(b => b.platformId), applied, summary.applied),
  };
}

export type DailyReport = ReturnType<typeof compose>;

export function getDailyReport(day?: string, opts: Options = {}): DailyReport {
  const ctx = context(opts);
  day ??= ctx.today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > ctx.today) throw new Error("Choose a local day through today (YYYY-MM-DD).");
  return (day < ctx.today && readDailyReportSnapshot(day, ctx)) || compose(day, ctx);
}

export function closePreviousDay(opts: Options = {}) {
  const ctx = context(opts);
  const day = new Date(Date.parse(ctx.today) - 86400000).toISOString().slice(0, 10);
  withTransaction(ctx.db, () => writeDailyReportSnapshot(compose(day, ctx), ctx.now.toISOString(), ctx));
}
