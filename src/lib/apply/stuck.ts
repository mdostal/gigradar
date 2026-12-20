// The evidence is authoritative. Issues are notifications, never work state.
import { getDb, withTransaction, type DbOption } from "../store/index.js";
import { listIssues, persistIssue, resolveIssue, type StoredIssue } from "../notify/issues.js";
import { BLOCKED_REASONS, OWNER_MESSAGES, type BlockedReason } from "./blockers.js";
import type { ApplyConfig } from "../types.js";

type Clock = string | Date | number;
type Settings = { apply?: ApplyConfig };
type Options = DbOption & {
  workStateFor?: (gigKey: string, episodeStartedAt: string) => "open" | "abandoned" | null | undefined;
};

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
    ORDER BY julianday(at), e.status IN ('filled','submitted'), e.source = 'report'
  `).all(gigKey ?? null, gigKey ?? null) as unknown as Evidence[];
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
  return { current, ignored, malformed };
}

export function episodeStartedAt(gigKey: string, at: string, opts: DbOption = {}): string {
  return episodes(at, opts, gigKey).current.get(gigKey)?.episodeStartedAt ?? at;
}

function detect(now: Clock, cfg: Settings, opts: Options) {
  const { current, ignored, malformed } = episodes(now, opts);
  const threshold = new Date(now).getTime() - (cfg.apply?.stuckAfterMinutes ?? 20) * 60_000;
  const items = [...current.values()].filter(item => {
    if (ignored.has(item.gigKey)) return false;
    const state = opts.workStateFor?.(item.gigKey, item.episodeStartedAt);
    if (state === "abandoned") return false;
    return item.reason !== "timeout" || (state !== "open" && Date.parse(item.since) <= threshold);
  });
  return { items, malformed };
}

/** The core's own words for a stuck reason: never page text. */
export function stuckMessage(reason: StuckItem["reason"]): string {
  return messages[reason];
}

export function listStuckApplications(now: Clock, cfg: Settings = {}, opts: Options = {}): StuckItem[] {
  return detect(now, cfg, opts).items;
}

function issueFor(item: StuckItem) {
  return {
    dedupeKey: `stuck:${item.gigKey}:${item.episodeStartedAt}`,
    source: "apply", severity: "error" as const, title: "Application stuck",
    message: messages[item.reason], context: { kind: "stuck-application", ...item },
  };
}

export function sweepStuck(now: Clock, opts: Options & { config?: Settings } = {}) {
  const db = opts.db ?? getDb();
  const stamp = { db, now: new Date(now).toISOString() };
  return withTransaction(db, () => {
    const { items, malformed } = detect(now, opts.config ?? {}, { ...opts, db });
    const issues = items.map(issueFor);
    const active = new Set(issues.map(i => i.dedupeKey));
    let raised = 0, resolved = 0;
    for (const row of db.prepare("SELECT id, dedupe_key FROM issues WHERE resolved_at IS NULL AND dedupe_key GLOB 'stuck:*'").all()) {
      if (!active.has(String(row.dedupe_key))) {
        resolveIssue(String(row.id), stamp);
        resolved++;
      }
    }
    for (const issue of issues) {
      if (persistIssue(issue, stamp).inserted) raised++;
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
export function currentIssues(now: Clock, cfg: Settings, open = true, opts: Options = {}): StoredIssue[] {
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
