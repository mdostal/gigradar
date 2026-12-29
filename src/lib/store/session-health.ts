import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { SessionBackendId } from "../auth/session-backend.js";
import type { SourceConfig } from "../types.js";

export type SessionStatus = "live" | "expiring" | "expired" | "challenge";

export function sessionWarningDays(cfg: SourceConfig): number {
  const raw = cfg.settings?.sessionWarningDays ?? process.env.GIGRADAR_SESSION_WARNING_DAYS;
  const days = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
  return typeof days === "number" && Number.isFinite(days) && days >= 0 ? days : 7;
}

export function expiryStatus(cfg: SourceConfig, inspection: {
  cookieExpiry: number | null;
  vaultExpiry: number | null;
}, now = Date.now()): SessionStatus {
  const deadline = Math.min(inspection.cookieExpiry ?? Infinity, inspection.vaultExpiry ?? Infinity);
  if (deadline <= now) return "expired";
  return deadline <= now + sessionWarningDays(cfg) * 86_400_000 ? "expiring" : "live";
}

export function recordSessionHealth(sourceId: string, backend: SessionBackendId, status: SessionStatus, opts: DbOption = {}) {
  (opts.db ?? getDb()).prepare(`INSERT INTO session_health (backend, source_id, status, checked_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(source_id) DO UPDATE SET backend=excluded.backend, status=excluded.status, checked_at=excluded.checked_at`)
    .run(backend, sourceId, status, new Date().toISOString());
}

export function sessionAlerts(opts: DbOption = {}) {
  const rows = (opts.db ?? getDb()).prepare(`SELECT source_id AS sourceId, status, checked_at AS checkedAt
    FROM session_health WHERE status != 'live' ORDER BY source_id`).all() as {
      sourceId: string; status: Exclude<SessionStatus, "live">; checkedAt: string;
    }[];
  return rows.map(row => ({ ...row, resyncUrl: "/issues#session-" + encodeURIComponent(row.sourceId) }));
}

export function probedVaultSession(sourceId: string, opts: DbOption = {}) {
  return !!(opts.db ?? getDb()).prepare("SELECT 1 FROM session_health WHERE source_id=? AND backend='portunus'").get(sourceId);
}

/** Every source a keepalive or inbox read last found in the Portunus vault. */
export function vaultSessionSources(opts: DbOption = {}): string[] {
  return ((opts.db ?? getDb()).prepare("SELECT source_id AS sourceId FROM session_health WHERE backend='portunus' ORDER BY source_id")
    .all() as { sourceId: string }[]).map(row => row.sourceId);
}
