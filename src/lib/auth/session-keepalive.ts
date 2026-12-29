// session-keepalive-refresh story (real-app-diagnosability epic follow-up).
// Owner's own real, repeated complaint (2026-09-09): "the sessions need to
// be maintained and refreshed -- that's simple, they come with tokens and
// liveliness and refresh, so just fucking do the work." Real, already-
// documented root cause (ateam.ts's own header comment, 2026-08-30,
// ateam-session-lifetime-blocker story, never fixed until now): "the
// session's own lifetime after capture appears short -- a fresh capture
// scraped real listings successfully, but a SEPARATE process reconnecting
// to the saved session file some minutes later failed isAuthenticatedATeam()
// -- consistent with a short-TTL token needing an active refresh this bare
// cookie-replay never exercises." A normal scan (or Capture Login) opens
// the browser, does its real work in a few seconds, and closes -- if a
// site's own client-side JS silently refreshes its session token on a
// background timer while the tab stays open, a scan that fast never gives
// that timer a chance to fire even once.
//
// THE FIX: periodically (more often than the real 30-min scan cycle) open
// each browser-session-auth source's REAL session, navigate to its real
// authenticated URL, and DWELL there for a real, meaningful duration
// (`dwellMs`) before closing -- giving any such background refresh timer a
// genuine chance to run. Reuses browser-session.ts's own
// withBrowserSession() (same three-tier self-healing acquisition every
// other browser-session-auth consumer already gets, headless for
// `attended: false`) rather than a second, parallel session-acquisition
// mechanism. On success, ALWAYS re-extracts and re-saves the (possibly
// now-refreshed) storageState -- regardless of which tier actually
// answered -- so a keepalive that merely confirmed tier 1 still works
// still captures whatever the dwell may have refreshed, not just the
// self-heal-only write-back withBrowserSession() itself does for tier 3.
//
// Best-effort, honestly: this is real engineering against an OBSERVED
// symptom, not a guarantee about any specific site's actual session
// architecture (a fixed, non-renewable absolute expiry -- which no amount
// of activity can extend -- remains possible and is not disprovable
// without directly observing that site's own server-side session logic).
// A keepalive failure is treated exactly like a normal scan's own
// session failure -- logged, not silently swallowed -- so this is honestly
// diagnosable either way, matching this epic's own standing discipline.
import { portunusSwitchedOn } from "../plugins/manager.js";
import type { Page } from "playwright";
import type { SourceConfig } from "../types.js";
import { withBrowserSession, filterStorageStateToAllowlist, type StorageState } from "./browser-session.js";
import { isPortunusAvailable, sessionBackendFrom } from "./session-backend.js";
import { persistCapturedSession, writeStorageStateAtomically } from "./session-capture.js";
import { existsSync } from "node:fs";
import { listPlatforms } from "../accounts/platforms.js";
import { domainMatchesAllowlist, SessionAuthError } from "./browser-session.js";
import { inspectSession } from "./session-readiness.js";
import { sessionStatePathFor } from "./session-capture.js";
import { VerificationChallengeError } from "../sources/verification-challenge.js";
import { expiryStatus, probedVaultSession, recordSessionHealth } from "../store/session-health.js";
import { SOURCE_ORIGINS, platformAllowlist } from "../sources/origins.js";
import { isAuthenticatedGoFractional } from "../sources/gofractional.js";
import { isAuthenticatedATeam } from "../sources/ateam.js";
import { isAuthenticatedWellfound } from "../sources/wellfound.js";

const MODULE_PREFIX = "gigradar session-keepalive";

/**
 * How long to sit on the real, authenticated page before closing again.
 * Deliberately generous (this runs headlessly, unattended, on its own
 * timer -- there is no human waiting on it) -- long enough to give a
 * plausible background refresh timer a real chance, short enough that a
 * handful of these running back-to-back across sources stays a
 * reasonable, bounded background cost.
 */
export const DEFAULT_KEEPALIVE_DWELL_MS = 20_000;

export interface KeepAliveTarget {
  sourceId: string;
  probeOnly?: boolean;
  /** Descriptor address, always scoped to this platform. */
  url: string;
  isAuthenticated: (page: Page) => Promise<boolean>;
}

const refreshChecks = {
  gofractional: isAuthenticatedGoFractional,
  ateam: isAuthenticatedATeam,
  wellfound: isAuthenticatedWellfound,
};

function allowedUrl(raw: string, origins: string[]) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && domainMatchesAllowlist(url.hostname, origins);
  } catch {
    return false;
  }
}

export function keepaliveTargets(): KeepAliveTarget[] {
  return listPlatforms().flatMap((platform): KeepAliveTarget[] => {
    const sourceId = platform.sourceIds.find(id => SOURCE_ORIGINS[id]) ?? platform.id;
    const origins = SOURCE_ORIGINS[sourceId] ?? platformAllowlist(sourceId);
    if (!origins?.length) return [];
    const adapter = platform.refreshAdapter;
    const url = [adapter ? platform.openProjectPages?.[0]?.url : platform.profilePages[0]?.url,
      platform.inboxPages?.[0]?.url, platform.openProjectPages?.[0]?.url, platform.home]
      .filter((candidate): candidate is string => !!candidate)
      .find(candidate => allowedUrl(candidate, [...origins]));
    if (!url) return [];
    if (adapter) return [{ sourceId, url, isAuthenticated: refreshChecks[adapter] }];
    return [{
      sourceId, url, probeOnly: true,
      async isAuthenticated(page) {
        if (!allowedUrl(page.url(), [...origins])) return false;
        // SPAs can render their account menu after navigation completes.
        const signedIn = page.locator([
          'a[href*="logout" i]', 'a[href*="signout" i]', '[data-testid*="user-menu" i]',
          '[aria-label*="account menu" i]', 'button:has-text("Sign out")', 'button:has-text("Log out")',
          ...(platform.signedInSelector ? [platform.signedInSelector] : []),
        ].join(", "));
        const login = page.locator('input[type=password], form[action*="login" i]');
        await signedIn.or(login).filter({ visible: true }).first().waitFor({ timeout: 5000 }).catch(() => {});
        if (!allowedUrl(page.url(), [...origins]) || await login.filter({ visible: true }).count()) return false;
        if (await signedIn.filter({ visible: true }).count()) return true;
        if (/\/(log-?in|sign-?in|authwall)(\/|$)/i.test(new URL(page.url()).pathname)) return false;
        // An unknown layout cannot prove either authentication or revocation.
        throw new VerificationChallengeError(sourceId, url);
      },
    }];
  });
}

export async function storedSource(sourceId: string, configured?: SourceConfig): Promise<SourceConfig | undefined> {
  if (configured && !configured.enabled) return;
  if (configured?.settings?.sessionStatePath || (configured?.settings?.sessionBackend && configured.settings.sessionBackend !== "local")) return configured;
  const path = sessionStatePathFor(sourceId);
  if (existsSync(path)) return { id: sourceId, enabled: true, settings: { ...configured?.settings, sessionStatePath: path } };
  if (configured?.settings?.sessionBackend === "local") return;
  // Imported vault entries may predate any scan configuration.
  const vault = { id: sourceId, enabled: true, settings: { ...configured?.settings, sessionBackend: "portunus" } };
  if (portunusSwitchedOn() && await isPortunusAvailable() && (probedVaultSession(sourceId) || (await inspectSession(vault)).readiness === "connected")) return vault;
}

export async function probeSession(target: KeepAliveTarget, cfg: SourceConfig) {
  const backend = sessionBackendFrom(cfg);
  try {
    await keepAliveSession(target, cfg);
    const inspection = await inspectSession(cfg);
    recordSessionHealth(cfg.id, backend, inspection.readiness === "needs-login" ? "expired" : expiryStatus(cfg, inspection));
  } catch (error) {
    // Never retain the browser error, page text or storage state.
    if (error instanceof VerificationChallengeError) recordSessionHealth(cfg.id, backend, "challenge");
    else if (error instanceof SessionAuthError) recordSessionHealth(cfg.id, backend, "expired");
    else {
      const inspection = await inspectSession(cfg);
      const status = inspection.readiness === "needs-login" ? "expired" : expiryStatus(cfg, inspection);
      // A browser failure cannot confirm a live session. Ask for verification
      // unless the stored deadline already calls for a renewal.
      recordSessionHealth(cfg.id, backend, status === "live" ? "challenge" : status);
    }
    throw error;
  }
}

/**
 * Runs one keepalive visit for `target` against `cfg`'s configured
 * session. Throws exactly the same real errors withBrowserSession() itself
 * would (session invalid, verification challenge, etc.) -- a caller
 * iterating multiple targets should catch per-target, matching
 * runner.ts's own per-source try/catch convention, never letting one
 * source's failure abort the others.
 */
export async function keepAliveSession(target: KeepAliveTarget, cfg: SourceConfig, dwellMs: number = DEFAULT_KEEPALIVE_DWELL_MS): Promise<void> {
  const allowedOrigins = SOURCE_ORIGINS[target.sourceId] ?? platformAllowlist(target.sourceId);
  if (!allowedOrigins || allowedOrigins.length === 0) {
    throw new Error(`${MODULE_PREFIX}: no origin allowlist registered for source "${target.sourceId}" (see src/lib/sources/origins.ts).`);
  }

  const sessionBackend = sessionBackendFrom(cfg);
  const sessionStatePath = cfg.settings?.sessionStatePath;
  if (sessionBackend === "local" && (typeof sessionStatePath !== "string" || sessionStatePath.length === 0)) {
    throw new Error(`${MODULE_PREFIX}: source "${target.sourceId}" is using the local session backend but has no settings.sessionStatePath configured.`);
  }

  await withBrowserSession(
    {
      sourceId: target.sourceId,
      storageStatePathSetting: sessionBackend === "local" ? (sessionStatePath as string) : undefined,
      sessionBackend,
      allowedOrigins: [...allowedOrigins],
      url: target.url,
      isAuthenticated: target.isAuthenticated,
      // This is an unattended, timer-driven background job -- never a
      // human watching for a window. Also what lets withBrowserSession()
      // reach its real-chrome self-heal tier HEADLESSLY on a session
      // failure (real-chrome-unattended-self-heal story) rather than
      // giving up after tier 1 alone.
      attended: false,
      snapshotOnly: target.probeOnly || sessionBackend === "portunus",
    },
    async (page) => {
      if (target.probeOnly) return;
      await page.waitForTimeout(dwellMs);

      if (sessionBackend === "portunus" && !(await target.isAuthenticated(page))) {
        throw new SessionAuthError(`${MODULE_PREFIX}: sign in again to "${target.sourceId}" before refreshing its session.`);
      }
      const fresh = (await page.context().storageState()) as StorageState;
      const scoped = filterStorageStateToAllowlist(fresh, [...allowedOrigins]);

      if (sessionBackend === "portunus") {
        // A login can expire or redirect while the page is dwelling.
        // Renew the vault entry only after the site's auth check succeeds again.
        if (scoped.cookies.length === 0) {
          throw new SessionAuthError(`${MODULE_PREFIX}: sign in again to "${target.sourceId}" before refreshing its session.`);
        }
        await persistCapturedSession(target.sourceId, scoped, sessionBackend, [...allowedOrigins]);
      } else if (scoped.cookies.length > 0 && typeof sessionStatePath === "string") {
        writeStorageStateAtomically(sessionStatePath, scoped);
      }
    },
  );
}
