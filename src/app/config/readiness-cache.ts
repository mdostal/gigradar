import { inspectSession, type SessionReadiness } from "@/lib/auth/session-readiness";
import { activeProfileId } from "@/lib/store/profile-context";
import type { Config } from "@/lib/types";

/**
 * Session readiness for page renders, stale-while-revalidate. A Portunus-backed
 * source spawns the portunus CLI to read its session, which took seconds per
 * render and made "/" take 2-4 s. A cached answer is served at once; when it is
 * older than READINESS_FRESH_MS one refresh (never more than one per source at
 * a time) runs in the background for the next render. The first render for a
 * source still checks live. Only this page's badges use the cache: the
 * scheduler and capture flows keep calling inspectSession directly. Answers
 * are kept per search profile (#660): two people with the same source
 * settings still have their own sign-ins.
 */
const READINESS_FRESH_MS = 60_000;
type Inspection = Awaited<ReturnType<typeof inspectSession>>;
const readinessCache = new Map<string, { at: number; value: Inspection; refreshing: boolean }>();

/** The cached session inspection (readiness and expiries) for page renders: the readiness badges and the session alerts. */
export async function pageSessionInspection(source: Config["sources"][number]): Promise<Inspection> {
  const key = JSON.stringify([activeProfileId(), source.id, source.settings ?? null]);
  const hit = readinessCache.get(key);
  if (!hit) {
    const value = await inspectSession(source);
    readinessCache.set(key, { at: Date.now(), value, refreshing: false });
    return value;
  }
  if (Date.now() - hit.at > READINESS_FRESH_MS && !hit.refreshing) {
    hit.refreshing = true;
    void inspectSession(source)
      .then((value) => readinessCache.set(key, { at: Date.now(), value, refreshing: false }))
      .catch(() => {
        hit.refreshing = false;
      });
  }
  return hit.value;
}

export async function pageReadiness(source: Config["sources"][number]): Promise<SessionReadiness> {
  return (await pageSessionInspection(source)).readiness;
}

/** Drops every cached answer, so the next render checks live. Call after a login capture, a config save or a profile switch. */
export function forgetPageReadiness(): void {
  readinessCache.clear();
}
