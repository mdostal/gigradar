import { listDailyActivity } from "./activity.js";
import { listDayMailEvents } from "../store/inbox-followups.js";
import type { ApplicationLedgerEntry } from "../store/applications.js";
import type { StoredGig } from "../store/types.js";
import type { getDb } from "../store/db.js";
import { listStuckApplications, type StuckItem } from "../apply/stuck.js";

import type { ApplyConfig } from "../types.js";

type Window = {
  start: string; end: string; asOf: string; db: ReturnType<typeof getDb>;
  gigs: StoredGig[]; applications: ApplicationLedgerEntry[]; apply?: ApplyConfig;
};
export function measurement(value: number, known = true) {
  return known ? { value, known } : { value: null, known };
}

export function dayOutcomes(w: Window) {
  const { db, start, end, gigs } = w;
  const activity = listDailyActivity({ sinceMs: Date.parse(start), gigs, inLine: () => true }, { db });
  const applications = new Map(w.applications.map(a => [a.gigKey, a]));
  const roles = new Map(gigs.map(g => [g.key, g]));
  const partial = !db.prepare("SELECT 1 FROM mailbox_runs WHERE outcome='ok' AND ran_at >= ? AND ran_at < ? LIMIT 1").get(start, end);
  const events = new Map<string, { gigKey: string; title: string; company?: string; kind: string; at: string; appliedAt: string | null }>();
  function add(gigKey: string, kind: string, at: string) {
    if (at < start || at >= end) return;
    const gig = roles.get(gigKey);
    const app = applications.get(gigKey);
    events.set(JSON.stringify([gigKey, kind, at]), {
      gigKey, kind, at, title: gig?.title ?? gigKey, company: gig?.company,
      appliedAt: app?.dateKnown ? app.submittedAt : null,
    });
  }
  for (const row of activity.replies) add(row.gigKey, row.stage === "interview" ? "Interview" : "Reply", row.at);
  for (const row of activity.rejections) add(row.gigKey, "Rejection", row.at);
  for (const mail of listDayMailEvents(start, end, { db })) {
    const kind = mail.outcome === "interview" ? "Interview" :
      mail.outcome === "rejection" || mail.outcome === "closed" ? "Rejection" : "Reply";
    add(mail.gigKey, kind, new Date(mail.receivedAt).toISOString());
  }
  const rows = [...events.values()].sort((a, b) => a.at.localeCompare(b.at));
  function count(kind: string) {
    const n = rows.filter(row => row.kind === kind).length;
    return measurement(n, !partial || n > 0);
  }
  return { partial, rows, replies: count("Reply"), interviews: count("Interview"), rejections: count("Rejection") };
}

export function dayStuck({ db, asOf, start, gigs, apply }: Window) {
  const key = (i: StuckItem) => JSON.stringify([i.gigKey, i.episodeStartedAt]);
  const live = listStuckApplications(asOf, { apply }, { db });
  const items = new Map(live.map(i => [key(i), { item: i, open: true }]));
  // A resolved notification preserves detection even after the detector clears.
  const issues = db.prepare(`SELECT context FROM issues WHERE dedupe_key GLOB 'stuck:*'
    AND raised_at <= ? AND (resolved_at IS NULL OR resolved_at >= ?) AND json_valid(context)
    ORDER BY raised_at`).all(asOf, start);
  for (const issue of issues) {
    const item = JSON.parse(String(issue.context)) as StuckItem | null;
    if (typeof item?.gigKey !== "string" || !Number.isFinite(Date.parse(item.episodeStartedAt))) continue;
    if (!items.has(key(item))) items.set(key(item), { item, open: false });
  }
  const roles = new Map(gigs.map(g => [g.key, g]));
  const history = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stuck_work'").get()
    ? db.prepare("SELECT history_json FROM stuck_work WHERE gig_key=? AND episode_started_at=?") : null;
  const rows = [...items.values()].map(({ item, open }) => {
    const gig = roles.get(item.gigKey);
    let timeline: { state: string; at: string }[] = [];
    const raw = history?.get(item.gigKey, item.episodeStartedAt)?.history_json;
    if (raw) {
      try {
        const steps = JSON.parse(String(raw));
        for (const s of steps) {
          const state = s?.state ?? s?.to;
          if (typeof state === "string" && Number.isFinite(Date.parse(s.at)) && s.at <= asOf) timeline.push({ state, at: s.at });
        }
      } catch { console.warn("Daily report skipped invalid stuck history"); }
    }
    if (!timeline.length) timeline.push({ state: "stuck", at: item.episodeStartedAt });
    timeline.sort((a, b) => a.at.localeCompare(b.at));
    return { gigKey: item.gigKey, role: gig?.title ?? item.gigKey, company: gig?.company,
      applyPlatform: item.platformId, reason: item.reason, open, timeline };
  });
  return { rows, open: measurement(live.length) };
}

export function dayHolds({ db, start, end, apply, asOf }: Window) {
  const note = "Learned limits arrive with pacing.";
  const configured = Object.entries(apply?.rateLimits ?? {}).flatMap(([platform, rate]) =>
    Number.isInteger(rate?.perDay) ? [{ platform, perDay: measurement(rate.perDay) }] : []);
  const active = db.prepare("SELECT platform, until FROM apply_platform_holds WHERE updated_at < ? AND until > ? ORDER BY platform")
    .all(end, asOf);
  const rows = db.prepare(`SELECT company, role, not_before AS until FROM apply_queue
    WHERE last_status='company-cap-hold' AND updated_at < ? AND (not_before IS NULL OR not_before > ?) ORDER BY company, role`).all(end, start);
  return { target: { daily: measurement(0, false), note }, limits: { configured, active, note }, employerHolds: { rows, note } };
}
