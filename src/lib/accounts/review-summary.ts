import { ConfigObjectSchema } from "../config/schema.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { getWeeklyReview } from "../store/weekly-reviews.js";
import { registerAllTrackers } from "../trackers/register-all.js";
import { listTrackers, trackerSourceId } from "../trackers/tracker.js";
import { atsPortalForUrl, WORKDAY_TENANT_PATTERN } from "./ats.js";
import { platformForTracker, resolveBoardId } from "./platforms.js";
import type { ProfileSnapshot } from "./profile-snapshot.js";
import { parseAccounts, rawSources } from "./registry.js";
import { reviewSlot } from "./review-slot.js";
import { capturePlan } from "./weekly-review.js";

function scheduleSummary(raw: Record<string, unknown>, now: Date, lastSlot?: string) {
  const schedule = ConfigObjectSchema.shape.weeklyReview.safeParse(raw.weeklyReview).data;
  const timeZone = (raw.profile as { timezone?: string } | undefined)?.timezone;
  const unavailable = { state: raw.weeklyReview === undefined ? "never configured" : "invalid", nextDue: null };
  if (!schedule || typeof timeZone !== "string" || !timeZone) return unavailable;
  try {
    const week = reviewSlot(now, timeZone, schedule);
    const done = lastSlot === week.slot;
    return {
      state: week.due && !done ? "overdue" : "scheduled",
      day: schedule.day, time: schedule.time, timeZone,
      nextDue: done ? week.nextWeek : week.thisWeek,
    };
  } catch {
    return unavailable;
  }
}

function supportedTrackers() {
  registerAllTrackers();
  return listTrackers().map((t) => ({ id: t.id, sourceId: trackerSourceId(t) }));
}

export function reviewSummary(raw: Record<string, unknown>, opts: DbOption & {
  now?: Date;
  trackers?: { id: string; sourceId: string }[];
} = {}) {
  const { accounts, invalid } = parseAccounts(raw);
  const aliases = ConfigObjectSchema.shape.platformAliases.safeParse(raw.platformAliases).data;
  const canonical = (id: string) => resolveBoardId(id, aliases) ?? id;
  const sources = rawSources(raw);
  const mail = new Set(["gmail-digest", "imap-mailbox"]);
  const disabledSources: string[] = [];
  const boards = new Map<string, { platform: string; sourceIds: string[]; trackerIds: string[]; missingTenants: string[] }>();
  function board(platform: string) {
    const row = boards.get(platform) ?? { platform, sourceIds: [], trackerIds: [], missingTenants: [] };
    boards.set(platform, row);
    return row;
  }
  for (const source of sources) {
    if (mail.has(source.kind ?? "") || mail.has(source.id)) {
      mail.add(source.id);
      continue;
    }
    if (!source.enabled) {
      disabledSources.push(source.id);
      continue;
    }
    const url = String(source.settings?.url ?? "");
    const portal = atsPortalForUrl(url);
    const platform = source.kind === "workday" ? "workday"
      : portal?.platform ?? resolveBoardId(source.id, aliases) ?? resolveBoardId(url, aliases) ?? source.id;
    const row = board(platform);
    row.sourceIds.push(source.id);
    const tenant = portal?.tenant ?? String(source.settings?.host ?? "").toLowerCase();
    if (platform === "workday" && WORKDAY_TENANT_PATTERN.test(tenant)
      && !accounts.some((a) => canonical(a.platform) === platform && a.tenants?.includes(tenant))
      && !row.missingTenants.includes(tenant)) row.missingTenants.push(tenant);
  }
  for (const t of opts.trackers ?? supportedTrackers()) {
    if (mail.has(t.sourceId) || mail.has(t.id)) continue;
    board(canonical(platformForTracker(t.id, t.sourceId).id)).trackerIds.push(t.id);
  }
  const platforms = Array.from(boards.values(), (row) => {
    const owners = accounts.filter((a) => canonical(a.platform) === row.platform
      || a.sourceIds?.some((id) => row.sourceIds.includes(id))
      || a.trackerIds?.some((id) => row.trackerIds.includes(id)));
    const state = owners.length ? "registered" : row.sourceIds.length ? "missing account" : "tracker only";
    const candidate = { id: "preview", platform: row.platform };
    const pages = state === "missing account" ? capturePlan(candidate, { accounts: [candidate] }) : [];
    return { ...row, state, accountIds: owners.map((a) => a.id), pages };
  });

  const { history, review } = getWeeklyReview(undefined, opts);
  // Use the same import window as runWeeklyReview. Later imports must not
  // retroactively turn an empty review into a successful capture.
  const db = opts.db ?? getDb();
  const latest = db.prepare(`
    SELECT
      (SELECT MAX(taken_at) FROM profile_snapshots WHERE account_id = ? AND platform = ?) AS profile,
      (SELECT MAX(taken_at) FROM platform_watch_captures WHERE account_id = ? AND platform = ?) AS platform`);
  const snapshots = db.prepare(`
    SELECT snapshot FROM profile_snapshots WHERE account_id = ? AND platform = ?
      AND taken_at > ? AND taken_at <= ?`);
  const coverage = accounts.map((a) => {
    const entry = review?.accounts.find((e) => e.accountId === a.id && e.platform === a.platform);
    const lastCapture = latest.get(a.id, a.platform, a.id, a.platform) as { profile: string | null; platform: string | null };
    const rows = snapshots.all(a.id, a.platform, history[1]?.takenAt ?? "", review?.takenAt ?? "");
    const fields = new Set<string>();
    for (const row of rows) {
      const snapshot = JSON.parse(String(row.snapshot)) as ProfileSnapshot;
      for (const [key, value] of Object.entries(snapshot.fields)) {
        if (Array.isArray(value) ? value.length : value != null) fields.add(key);
      }
    }
    const plan = capturePlan(a, raw);
    const missing = ["profile", "platform"].filter((surface) =>
      !plan.some((p) => (p.kind === "profile" ? "profile" : "platform") === surface));
    const pages = plan.filter((p) => !entry || (p.kind === "profile" && !fields.size)
      || entry.needsHuman?.pages.some((q) => q.kind === p.kind && q.url === p.url));
    return { accountId: a.id, lastCapture, reviewed: !!entry, profileFields: fields.size, pages, missing,
      complete: !!entry && !entry.needsHuman && fields.size > 0 && !missing.length };
  });
  const gaps = platforms.filter((p) => p.state === "missing account" || p.missingTenants.length);
  const setup = "https://github.com/mdostal/gigradar/blob/dev/docs/PANT-3254.md#";
  return {
    schedule: scheduleSummary(raw, opts.now ?? new Date(), review?.slot),
    lastReview: history[0] ?? null,
    status: !review ? "never reviewed" : coverage.length && coverage.every((a) => a.complete)
      && !gaps.length && !invalid.length ? "complete" : "partial",
    coverage, platforms, disabledSources, invalidAccountCount: invalid.length,
    setup: { schedule: setup + "schedule", accounts: setup + "accounts", captures: setup + "captures" },
  };
}
