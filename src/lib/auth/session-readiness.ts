import { openSessionBackend } from "./session-store.js";
// stale-pages-and-source-status epic, source-login-status-badge story. A
// cheap, passive check for the /config Sources list badge and the
// dashboard's sign-in alerts (src/app/session-alerts.tsx) — deliberately
// NOT the same thing as capture-guidance.ts's checkCaptureReadiness(),
// which needs a live, currently-open Playwright Page and an LLM call, and
// only makes sense mid-Capture-Login. This module answers a narrower
// question with no browser/LLM involved at all: "does source X already have
// a captured session on disk (or in Portunus) that at least PARSES as a
// storageState, and when does it stop being kept?"
//
// PANT-1845 added the expiry half. Two deadlines are read, never a cookie
// value: the Portunus record's retention deadline, and the earliest
// persistent expiry among the auth cookies the owner names in
// `settings.sessionExpiryCookieNames` (other cookies are ignored, since
// tracking and preference cookies expire on unrelated schedules). Neither
// proves the session still works: a site can revoke it at any time.
import { resolveAllowedOrigins, resolveLoginUrl, SOURCE_ORIGINS, platformAllowlist } from "../sources/origins.js";
import { resolveEnvString } from "../config/load.js";
import type { SourceConfig } from "../types.js";
import { filterStorageStateToAllowlist } from "./browser-session.js";
import { PORTUNUS_SESSION_ACCOUNT, readSessionWithExpiryViaPortunus, sessionBackendFrom } from "./session-backend.js";
import { sessionStatePathFor } from "./session-capture.js";

export type SessionReadiness = "no-login-needed" | "connected" | "needs-login";

/**
 * Same predicate as config-client.tsx's showsCaptureLogin(), re-expressed
 * against the raw (server-side) SourceConfig shape rather than the client's
 * DraftSource/pairs shape — not imported from config-client.tsx directly
 * since that's a "use client" module and this runs in a Server Component.
 */
export function needsBrowserSessionAuth(cfg: SourceConfig): boolean {
  if (cfg.id in SOURCE_ORIGINS || (platformAllowlist(cfg.id) && (cfg.settings?.sessionBackend || cfg.settings?.sessionStatePath))) return true;
  return cfg.settings?.customAuth === "browser-session" ||
    (cfg.kind !== "gmail-digest" && cfg.kind !== "imap-mailbox" && !!resolveLoginUrl(cfg.id, cfg) && !!resolveAllowedOrigins(cfg.id, cfg));
}

/**
 * Reads stored session metadata without opening a browser or calling an
 * LLM, and without exposing cookie values — safe to call for every
 * configured source on a page render.
 *
 * The local backend reuses readStorageStateFile() (decrypt + shape-check,
 * migrate-on-read for legacy plaintext files): session files are encrypted
 * at rest, so a decrypt-free read would misreport every encrypted session
 * as "needs-login". The Portunus backend is a real subprocess spawn (same
 * cost as isPortunusAvailable()).
 *
 * Any thrown error (missing file, bad decrypt, wrong shape, Portunus
 * unavailable or not found, an unrecognized settings.sessionBackend) is
 * reported as "needs-login" and never reaches the caller: this is a
 * passive status check and must never be the reason a page fails to load.
 */
export async function inspectSession(cfg: SourceConfig): Promise<{
  readiness: SessionReadiness;
  cookieExpiry: number | null;
  vaultExpiry: number | null;
}> {
  if (!needsBrowserSessionAuth(cfg)) {
    return { readiness: "no-login-needed", cookieExpiry: null, vaultExpiry: null };
  }

  try {
    const backend = sessionBackendFrom(cfg);
    const configuredPath = cfg.settings?.sessionStatePath;
    const localPath = backend === "local"
      ? (typeof configuredPath === "string" && configuredPath.length > 0
        ? resolveEnvString(configuredPath, "session state path")
        : sessionStatePathFor(cfg.id))
      : undefined;
    const { session, vaultExpiry } = backend === "portunus"
      ? await readSessionWithExpiryViaPortunus(cfg.id, PORTUNUS_SESSION_ACCOUNT)
      : {
        session: await openSessionBackend(cfg.id, backend, localPath).read(),
        vaultExpiry: null,
      };
    const domains = resolveAllowedOrigins(cfg.id, cfg);
    const cookies = domains ? filterStorageStateToAllowlist(session, [...domains]).cookies : [];
    // Track only explicitly configured auth cookies. Tracking or preference
    // cookies can have short lifetimes unrelated to the sign-in.
    const names = cfg.settings?.sessionExpiryCookieNames;
    const deadlines = Array.isArray(names)
      ? cookies.filter((cookie) => names.includes(cookie.name) && cookie.expires > 0)
        .map((cookie) => cookie.expires * 1000)
      : [];
    return {
      readiness: "connected",
      vaultExpiry,
      cookieExpiry: deadlines.length ? Math.min(...deadlines) : null,
    };
  } catch {
    return { readiness: "needs-login", cookieExpiry: null, vaultExpiry: null };
  }
}

export async function checkSessionReadiness(cfg: SourceConfig): Promise<SessionReadiness> {
  return (await inspectSession(cfg)).readiness;
}
