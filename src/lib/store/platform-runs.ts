import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { PlatformInboxAuthState } from "../inbox/platform-adapter.js";

export function platformRuns(day: string, opts: DbOption = {}) {
  return (opts.db ?? getDb()).prepare(`
    SELECT platform, outcome, auth_state AS authState, threads, invites, new_messages AS newMessages
    FROM platform_inbox_runs WHERE day=? ORDER BY platform
  `).all(day) as {
    platform: string; outcome: string; authState: PlatformInboxAuthState | null;
    threads: number; invites: number; newMessages: number;
  }[];
}

export function nextPlatformRead(platform: string, opts: DbOption) {
  return Number((opts.db ?? getDb()).prepare(
    "SELECT max(retry_at) AS until FROM platform_inbox_runs WHERE platform=?"
  ).get(platform)?.until ?? 0);
}

export function claimPlatformRead(day: string, platform: string, now: number, retryAt: number, opts: DbOption) {
  return !!(opts.db ?? getDb()).prepare(`
    INSERT OR IGNORE INTO platform_inbox_runs(day, platform, retry_at, outcome)
    SELECT ?, ?, ?, 'started' WHERE NOT EXISTS
      (SELECT 1 FROM platform_inbox_runs WHERE platform=? AND retry_at>?)
    ON CONFLICT(platform, day) DO UPDATE SET retry_at=excluded.retry_at, outcome='started' WHERE outcome='deferred'
  `).run(day, platform, retryAt, platform, now).changes;
}

export function finishPlatformRead(day: string, platform: string, result: {
  outcome: "read" | "handoff" | "skipped" | "failed" | "deferred";
  authState?: PlatformInboxAuthState;
  threads?: number; invites?: number; newMessages?: number; retryAt?: number;
}, opts: DbOption) {
  (opts.db ?? getDb()).prepare(`
    UPDATE platform_inbox_runs SET outcome=?, auth_state=?, threads=?, invites=?, new_messages=?,
      retry_at=coalesce(?,retry_at) WHERE day=? AND platform=?
  `).run(result.outcome, result.authState ?? null, result.threads ?? 0, result.invites ?? 0,
    result.newMessages ?? 0, result.retryAt ?? null, day, platform);
}
