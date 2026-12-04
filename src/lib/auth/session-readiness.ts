import { resolveAllowedOrigins, SOURCE_ORIGINS } from "../sources/origins.js";
import { resolveEnvString } from "../config/load.js";
import type { SourceConfig } from "../types.js";
import { filterStorageStateToAllowlist, readStorageStateFile } from "./browser-session.js";
import { PORTUNUS_SESSION_ACCOUNT, readSessionWithExpiryViaPortunus, sessionBackendFrom } from "./session-backend.js";
import { sessionStatePathFor } from "./session-capture.js";

export type SessionReadiness = "no-login-needed" | "connected" | "needs-login";

/**
 * Same predicate as config-client.tsx's showsCaptureLogin(), re-expressed
 * against the raw (server-side) SourceConfig shape rather than the client's
 * DraftSource/pairs shape — not imported from config-client.tsx directly
 * since that's a "use client" module and this runs in a Server Component.
 */
function needsBrowserSessionAuth(cfg: SourceConfig): boolean {
  if (cfg.id in SOURCE_ORIGINS) return true;
  return cfg.settings?.customAuth === "browser-session";
}

/** Reads stored session metadata without opening a browser or exposing cookie values. */
export async function inspectSession(cfg: SourceConfig): Promise<{
  readiness: SessionReadiness;
  cookieExpiry: number | null;
  vaultExpiry: number | null;
}> {
  if (!needsBrowserSessionAuth(cfg)) {
    return { readiness: "no-login-needed", cookieExpiry: null, vaultExpiry: null };
  }

  try {
    const configuredPath = cfg.settings?.sessionStatePath;
    const { session, vaultExpiry } = sessionBackendFrom(cfg) === "portunus"
      ? await readSessionWithExpiryViaPortunus(cfg.id, PORTUNUS_SESSION_ACCOUNT)
      : {
        session: readStorageStateFile(typeof configuredPath === "string" && configuredPath.length > 0
          ? resolveEnvString(configuredPath, "session state path")
          : sessionStatePathFor(cfg.id)),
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
