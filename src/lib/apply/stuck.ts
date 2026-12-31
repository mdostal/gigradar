import { postingClosed, transition, workFor } from "../store/stuck-work.js";
// The evidence is authoritative. Issues are notifications, never work state.
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { listIssues, persistIssue, resolveIssue, type RaiseIssueInput, type StoredIssue } from "../notify/issues.js";
import { applicationNameFor, needsAnswerNotice } from "../notify/application.js";
import { BLOCKED_REASONS, OWNER_MESSAGES, type BlockedReason } from "./blockers.js";
import type { ApplyConfig } from "../types.js";
import { signInAsksOwner, signInReportFor } from "./signed-out.js";

type Clock = string | Date | number;
type Settings = { apply?: ApplyConfig };

export interface StuckItem {
  gigKey: string;
  episodeStartedAt: string;
  reason: BlockedReason | "needs-answer" | "timeout" | "needs-human" | "relay-stopped";
  platformId: string;
  discoveryBoard?: string;
  since: string;
  source: "report" | "attempt" | "queue";
}

const messages = {
  ...OWNER_MESSAGES,
  timeout: "The application started but no outcome was reported. Check its progress.",
  "needs-human": "The application needs help from the owner. Check the application tab.",
  "relay-stopped": "The browser relay stopped. Check the application before retrying.",
};

interface Evidence {
  gig: string;
  platform: string;
  at: string;
  status: string;
  reason: string | null;
  source: StuckItem["source"] | "application";
  board: string | null;
  ignored: number;
}

function reasonFor(row: Evidence): StuckItem["reason"] | null {
  switch (row.status) {
    case "running":
    case "started": return "timeout";
    case "needs-human":
    case "needs-answer": return row.status;
    case "blocked":
      if (!BLOCKED_REASONS.includes(row.reason as BlockedReason)) throw new Error("Invalid blocker");
      return row.reason as BlockedReason;
    case "failed":
    case "interrupted": {
      const reasons: unknown = JSON.parse(row.reason ?? "[]");
      if (!Array.isArray(reasons) || reasons.some(r => typeof r !== "string")) throw new Error("Invalid reasons");
      return reasons.some(r => r.includes("the agent stopped relaying preview calls") || r === "relay-stopped")
        ? "relay-stopped" : null;
    }
    default: return null;
  }
}

// Replay in observation order. A terminal event wins ties, including a
// submission recorded at exactly the start of an episode.
function episodes(now: Clock, opts: DbOption, gigKey?: string) {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`
    WITH evidence(gig, platform, at, status, reason, source) AS (
      SELECT gig_key, platform, observed_at, status, reason, 'report' FROM apply_browser_reports
        WHERE status IN ('started','blocked','needs-answer','filled')
      UNION ALL
      SELECT gig_key, platform, CASE WHEN status = 'running' THEN started_at ELSE finished_at END,
        status, reasons, 'attempt' FROM apply_attempts
        WHERE (status = 'running' AND finished_at IS NULL)
           OR status IN ('submitted','needs-human','failed','interrupted')
      UNION ALL
      SELECT gig_key, platform, updated_at, last_status, NULL, 'queue' FROM apply_queue
        WHERE state = 'parked' AND last_status = 'needs-answer'
      UNION ALL
      SELECT gig_key, NULL, submitted_at, 'submitted', NULL, 'application' FROM applications
    )
    SELECT e.*, g.source_id AS board,
      (g.status = 'ignored' AND length(trim(g.outcome_note)) > 0) AS ignored
    FROM evidence e LEFT JOIN gigs g ON g.key = e.gig
    WHERE (? IS NULL OR e.gig = ?)
      AND NOT EXISTS (SELECT 1 FROM stuck_work w WHERE w.gig_key=e.gig AND w.state='abandoned' AND w.updated_at<=?
        AND julianday(e.at)<=julianday(w.updated_at))
    ORDER BY julianday(at), e.status IN ('filled','submitted'), e.source = 'report'
  `).all(gigKey ?? null, gigKey ?? null, new Date(now).toISOString()) as unknown as Evidence[];
  const current = new Map<string, StuckItem>();
  const ignored = new Set<string>();
  let malformed = false;
  const cutoff = new Date(now).getTime();
  for (const row of rows) {
    const ms = Date.parse(row.at);
    if (!row.gig?.trim() || !Number.isFinite(ms) || (row.source !== "application" && !row.platform?.trim())) {
      malformed = true;
      continue;
    }
    if (ms > cutoff) continue;
    if (row.ignored) ignored.add(row.gig);
    if (row.status === "filled" || row.status === "submitted") {
      current.delete(row.gig);
      continue;
    }
    let reason;
    try { reason = reasonFor(row); }
    catch { malformed = true; continue; }
    if (!reason || row.source === "application") continue;
    const prior = current.get(row.gig);
    // A repeat start cannot postpone an existing timeout or hide a blocker.
    if (prior && reason === "timeout") continue;
    const since = new Date(ms).toISOString();
    current.set(row.gig, {
      gigKey: row.gig, episodeStartedAt: prior?.episodeStartedAt ?? since,
      platformId: row.platform, source: row.source, reason, since,
      ...(row.board ? { discoveryBoard: row.board } : {}),
    });
  }
  // The queue may have been the sole evidence before Undo, or a form
  // may now be filled but still awaiting the work-together submit.
  for (const row of db.prepare(`SELECT * FROM stuck_work WHERE state NOT IN ('submitted','abandoned')
    AND (? IS NULL OR gig_key=?) AND episode_started_at<=?
    AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.gig_key=stuck_work.gig_key
      AND julianday(a.submitted_at)>=julianday(stuck_work.episode_started_at))`)
    .all(gigKey ?? null, gigKey ?? null, new Date(now).toISOString())) {
    try {
      const saved: StuckItem = JSON.parse(String(row.blocker_json));
      if (saved.gigKey !== row.gig_key || saved.episodeStartedAt !== row.episode_started_at ||
          !Array.isArray(JSON.parse(String(row.history_json)))) throw new Error("Invalid work");
      const recent = current.get(saved.gigKey);
      current.set(saved.gigKey, recent && recent.since > saved.since && recent.reason !== "timeout"
        ? { ...recent, episodeStartedAt: saved.episodeStartedAt } : saved);
    } catch { malformed = true; current.delete(String(row.gig_key)); }
  }
  return { current, ignored, malformed };
}

export function episodeStartedAt(gigKey: string, at: string, opts: DbOption = {}): string {
  return episodes(at, opts, gigKey).current.get(gigKey)?.episodeStartedAt ?? at;
}

function detect(now: Clock, cfg: Settings, opts: DbOption) {
  const { current, ignored, malformed } = episodes(now, opts);
  const threshold = new Date(now).getTime() - (cfg.apply?.stuckAfterMinutes ?? 20) * 60_000;
  const items = [...current.values()].filter(item => {
    if (workFor(item, opts.db)) return true;
    if (ignored.has(item.gigKey)) return false;
    return item.reason !== "timeout" || Date.parse(item.since) <= threshold;
  });
  return { items, malformed };
}

/** The core's own words for a stuck reason: never page text. */
export function stuckMessage(reason: StuckItem["reason"]): string {
  return messages[reason];
}

export function listStuckApplications(now: Clock, cfg: Settings = {}, opts: DbOption = {}): StuckItem[] {
  return detect(now, cfg, opts).items;
}

/** What the owner is told when an application is stuck. Reasons without a line here are gigradar's own trouble: they go in the daily summary. */
const OWNER_STEPS: Partial<Record<StuckItem["reason"], string>> = {
  captcha: "It stopped at a check that only a person can pass.",
  "sign-in": "The site asks you to sign in before it can go on.",
  verification: "The site sent you a code or a link to confirm.",
  assessment: "The site asks for an assessment. Decide whether to take it.",
  other: "It is blocked and cannot go on without you.",
  "needs-answer": "It asks something only you can answer.",
  "needs-human": "It stopped at a step only you can do.",
};

function withNotice(item: StuckItem, db: DbOption["db"]): RaiseIssueInput {
  const step = OWNER_STEPS[item.reason];
  return { ...issueFor(item), ...(step ? { notify: needsAnswerNotice(item.gigKey, applicationNameFor(item.gigKey, { db }), step, {
    db, ...(item.source === "report" ? { stuckSince: item.episodeStartedAt } : {}),
  }) } : {}) };
}

function issueFor(item: StuckItem) {
  return {
    dedupeKey: `stuck:${item.gigKey}:${item.episodeStartedAt}`,
    source: "apply", severity: "error" as const, title: "Application stuck",
    message: messages[item.reason], context: { kind: "stuck-application", ...item },
  };
}

export function sweepStuck(now: Clock, opts: DbOption & { config?: Settings; reporting?: boolean } = {}) {
  const db = opts.db ?? getDb();
  const stamp = { db, now: new Date(now).toISOString() };
  return withTransaction(db, () => {
    const { items, malformed } = detect(now, opts.config ?? {}, { ...opts, db });
    const issues = items.filter(item => {
      const work = workFor(item, db);
      const age = Date.parse(stamp.now) - Date.parse(work?.updated_at ?? item.since);
      const closed = postingClosed(item.gigKey, stamp.now, db);
      // A late browser observation must be replayable. Reporting raises
      // flags and reopens work, but never finishes queue items itself.
      if (!opts.reporting && (closed || age >= (opts.config?.apply?.stuckAutoAbandonDays ?? 7) * 86400000)) {
        const reason = closed ? "posting-closed" : "unattended";
        transition(item, { via: "sweep", state: "abandoned", reason }, stamp);
        persistIssue({ source: "apply", severity: "warning", title: "Application automatically abandoned",
          dedupeKey: "auto:" + issueFor(item).dedupeKey, message: item.gigKey + " (" + reason + ")",
          notify: { kind: "problem", page: "/apply", action: "Open applications to finish", body: "",
            title: `Given up on ${applicationNameFor(item.gigKey, { db })}: ${closed ? "the posting closed" : "it waited too long"}` } }, stamp);
        return false;
      }
      if (work?.lease_until && work.lease_until <= stamp.now) {
        transition(item, { via: "sweep", state: "stuck", reason: "lease-lapsed" }, stamp);
      } else if (work?.state === "owner-cleared" && item.source === "report" &&
                 item.reason !== "timeout" && item.since > work.updated_at) {
        transition(item, { via: "report", state: "reopened" }, stamp);
      }
      return true;
    }).map(issueFor);
    const active = new Set(issues.map(i => i.dedupeKey));
    let raised = 0, resolved = 0;
    for (const row of db.prepare("SELECT id, dedupe_key FROM issues WHERE resolved_at IS NULL AND dedupe_key GLOB 'stuck:*'").all()) {
      if (!active.has(String(row.dedupe_key))) {
        resolveIssue(String(row.id), stamp);
        resolved++;
      }
    }
    for (const issue of issues) {
      // #670: the owner hears about a signed-out board once. Other gigs blocked
      // in the same stretch stay listed (currentIssues) but raise no notification.
      const item = issue.context;
      if (item.reason === "sign-in" && item.source === "report") {
        const reportId = signInReportFor(item.gigKey, item.since, { db });
        if (reportId && !signInAsksOwner(reportId, { db })) continue;
      }
      if (persistIssue(withNotice(item, db), stamp).inserted) raised++;
    }
    if (malformed) persistIssue({
      source: "apply", severity: "warning", title: "Invalid application evidence",
      message: "A malformed application record was skipped. Check the application history.",
    }, stamp);
    return { raised, resolved };
  });
}

// A derived issue has no persistent id yet. Keep real ids on matches and
// suppress stale open notifications until the next sweep resolves them.
export function currentIssues(now: Clock, cfg: Settings, open = true, opts: DbOption = {}): StoredIssue[] {
  const stored = listIssues(open ? { open: true } : {}, opts);
  const existing = new Map(stored.filter(i => !i.resolvedAt).map(i => [i.dedupeKey, i]));
  const stuck = listStuckApplications(now, cfg, opts).map(item => {
    const issue = issueFor(item);
    const saved = existing.get(issue.dedupeKey);
    return { ...issue, id: saved?.id ?? issue.dedupeKey, raisedAt: saved?.raisedAt ?? item.since, resolvedAt: null };
  });
  return [
    ...stuck.sort((a, b) => b.raisedAt.localeCompare(a.raisedAt)),
    ...stored.filter(i => i.resolvedAt || !i.dedupeKey?.startsWith("stuck:")),
  ];
}

export function recordStuckSubmission(gigKey: string, now: string, channel: string, holder: string | undefined, db = getDb()) {
  const item = episodes(now, { db }, gigKey).current.get(gigKey);
  if (!item) return;
  // A normal start immediately followed by success is not a stuck episode.
  if (item.reason === "timeout" && !workFor(item, db) &&
      !db.prepare("SELECT 1 FROM issues WHERE dedupe_key=? AND resolved_at IS NULL").get(issueFor(item).dedupeKey) &&
      Date.parse(now) - Date.parse(item.since) < 20 * 60000) return;
  transition(item, { via: "record", state: "submitted", holder, channel }, { db, now });
}

export function changeWork(gigKey: string, episodeId: string, move: Parameters<typeof transition>[1], cfg: Settings, now = new Date().toISOString()) {
  const db = getDb();
  return withTransaction(db, () => {
    const current = listStuckApplications(now, cfg, { db }).find(i => i.gigKey === gigKey);
    let item = current;
    if (move.state === "stuck" && move.reason === "undo") {
      const row = db.prepare(`SELECT blocker_json FROM stuck_work WHERE gig_key=? AND episode_started_at=?
        AND state='abandoned' AND NOT EXISTS (SELECT 1 FROM applications WHERE gig_key=? AND submitted_at>=?)
        AND NOT EXISTS (SELECT 1 FROM stuck_work WHERE gig_key=? AND episode_started_at>?)`)
        .get(gigKey, episodeId, gigKey, episodeId, gigKey, episodeId);
      if (current || !row) throw new Error("Cannot undo this episode");
      item = JSON.parse(String(row.blocker_json)) as StuckItem;
    }
    if (!item || item.episodeStartedAt !== episodeId) throw new Error("No matching open stuck episode");
    const old = workFor(item, db);
    if (move.via === "resume" && old?.lease_until && old.lease_until <= now)
      transition(item, { via: "sweep", state: "stuck", reason: "lease-lapsed" }, { db, now });
    const work = transition(item, move, { db, now, minutes: cfg.apply?.stuckLeaseMinutes });
    if (work.state === "stuck") persistIssue(withNotice(item, db), { db, now });
    return { item, work };
  });
}
