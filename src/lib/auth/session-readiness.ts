import { openSessionBackend } from "./session-store.js";
// stale-pages-and-source-status epic, source-login-status-badge story. A
// cheap, passive check for the /config Sources list badge — deliberately
// NOT the same thing as capture-guidance.ts's checkCaptureReadiness(),
// which needs a live, currently-open Playwright Page and an LLM call, and
// only makes sense mid-Capture-Login. This module answers a narrower
// question with no browser/LLM involved at all: "does source X already have
// a captured session on disk (or in Portunus) that at least PARSES as a
// storageState?" — not whether that session is still valid/unexpired (see
// this story's design-discussion.md §7 open question 1: shipping the simple
// version deliberately, expiry-awareness is a real, flagged fast-follow).
import { resolveAllowedOrigins, resolveLoginUrl, SOURCE_ORIGINS } from "../sources/origins.js";
import type { SourceConfig } from "../types.js";
import { sessionBackendFrom } from "./session-backend.js";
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
  return cfg.settings?.customAuth === "browser-session" ||
    (cfg.kind !== "gmail-digest" && cfg.kind !== "imap-mailbox" && !!resolveLoginUrl(cfg.id, cfg) && !!resolveAllowedOrigins(cfg.id, cfg));
}

/** Checks the configured store without opening a browser or exposing session values. */
export async function checkSessionReadiness(cfg: SourceConfig): Promise<SessionReadiness> {
  try {
    if (!needsBrowserSessionAuth(cfg)) return "no-login-needed";

    const backend = sessionBackendFrom(cfg);
    const localPath = backend === "local" ? sessionStatePathFor(cfg.id) : undefined;
    await openSessionBackend(cfg.id, backend, localPath).read();
    return "connected";
  } catch {
    return "needs-login";
  }
}
