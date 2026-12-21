import { setTimeout as delay } from "node:timers/promises";
import { listPlatforms } from "../lib/accounts/platforms.js";
import { filterStorageStateToAllowlist } from "../lib/auth/browser-session.js";
import { sessionBackendFrom } from "../lib/auth/session-backend.js";
import { storedSource } from "../lib/auth/session-keepalive.js";
import { inspectSession } from "../lib/auth/session-readiness.js";
import { openSessionBackend } from "../lib/auth/session-store.js";
import { resolveEnvString } from "../lib/config/load.js";
import { localDay } from "../lib/daily/settings.js";
import { mapLimited } from "../lib/inbox/map-limited.js";
import { listPlatformInboxAdapters } from "../lib/inbox/platform-adapter.js";
import { fetchPortalInbox, InboxRateLimit, inboxRetryAt } from "../lib/inbox/portal-adapters.js";
import { platformAllowlist, resolveAllowedOrigins } from "../lib/sources/origins.js";
import { claimPlatformRead, finishPlatformRead, nextPlatformRead, platformRuns } from "../lib/store/platform-runs.js";
import { expiryStatus, recordSessionHealth, sessionAlerts } from "../lib/store/session-health.js";
import { getPlatformInboxCursor, recordPlatformInboxSweep } from "../lib/store/unified-inbox.js";
import type { DailyMailSweepOptions } from "./daily-mail.js";

// Return the earliest deferred read, so the minute job can resume after a
// late previous-day run without making the mail sweep wait for a browser.
export async function sweepPlatforms(opts: DailyMailSweepOptions) {
  const started = performance.now();
  const now = new Date(opts.now ?? Date.now());
  const day = localDay(now, opts.timezone);
  const done = new Set(platformRuns(day, opts).filter(r => r.outcome !== "deferred").map(r => r.platform));
  const ids = new Set([
    ...listPlatforms().filter(p => p.inboxPages?.length).map(p => p.id),
    ...listPlatformInboxAdapters().map(a => a.platformId),
  ]);
  let resume = Infinity;
  await mapLimited([...ids].filter(id => !done.has(id)), 2, async id => {
    const time = () => now.getTime() + Math.floor(performance.now() - started);
    let claimed = false;
    try {
      const until = nextPlatformRead(id, opts);
      if (until > time()) {
        resume = Math.min(resume, until);
        return;
      }
      const cfg = await storedSource(id, opts.config.sources.find(s => s.id === id));
      if (!cfg) return;
      await delay(Math.floor(Math.random() * 1000));
      claimed = claimPlatformRead(day, id, time(), inboxRetryAt(id, time()), opts);
      if (!claimed) return;
      const backend = sessionBackendFrom(cfg);
      const accountId = opts.config.accounts?.find(a => a.platform === id)?.id ?? id;
      const base = { platformId: id, accountId, now: now.toISOString() };
      const skip = (authState: "expired" | "challenge") => {
        recordSessionHealth(id, backend, authState, opts);
        recordPlatformInboxSweep({ ...base, result: { authState, threads: [], invites: [] } }, opts);
        finishPlatformRead(day, id, { outcome: "skipped", authState }, opts);
      };
      const alert = sessionAlerts(opts).find(a => a.sourceId === id);
      if (alert && alert.status !== "expiring") return skip(alert.status);
      const inspection = await inspectSession(cfg);
      if (inspection.readiness === "needs-login" || expiryStatus(cfg, inspection, time()) === "expired") return skip("expired");

      const path = cfg.settings?.sessionStatePath;
      const localPath = typeof path === "string" ? resolveEnvString(path, "session state path") : undefined;
      const origins = platformAllowlist(id) ?? resolveAllowedOrigins(id, cfg);
      if (!origins?.length) throw new Error("Missing platform scope");
      const state = await openSessionBackend(id, backend, localPath).read();
      const storageState = filterStorageStateToAllowlist(state, origins);
      const cursor = getPlatformInboxCursor(id, accountId, opts)?.cursor;
      const result = await fetchPortalInbox(id, { accountId, storageState, cursor });
      if (result.authState !== "ok") return skip(result.authState);
      const { newMessages } = recordPlatformInboxSweep({ ...base, storageState, result }, opts);
      finishPlatformRead(day, id, {
        outcome: result.handoff ? "handoff" : "read", authState: result.authState,
        threads: result.threads.length, invites: result.invites.length, newMessages,
      }, opts);
    } catch (error) {
      // Never persist browser exceptions or session material.
      if (error instanceof InboxRateLimit && claimed) {
        resume = Math.min(resume, error.retryAt);
        finishPlatformRead(day, id, { outcome: "deferred", retryAt: error.retryAt }, opts);
      } else if (claimed || claimPlatformRead(day, id, time(), time(), opts)) {
        finishPlatformRead(day, id, { outcome: "failed" }, opts);
      }
    }
  });
  return resume;
}
