// What the Now/Today strip says about today: applications sent, the submit
// policy, the next call and the open holds. Split from layout.tsx so it can
// be tested without rendering.
import { submitPolicySummary } from "@/lib/apply/submit-policy";
import { countStaleCalendarPlaceholders, listCalendarPlaceholders } from "@/lib/scheduling/calendar-placeholders";
import { nextCall } from "@/lib/scheduling/next-call";
import { submissionsOnDay } from "@/lib/store";
import type { NowStripData } from "./now-strip";

type TodayStrip = Pick<NowStripData, "appliedToday" | "dailyCap" | "submitMode" | "nextCallLabel" | "placeholders" | "staleHoldCount">;

/** Reads one part of the strip; a store that is not set up yet gives `fallback` rather than no page at all. */
function readOr<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** `raw` is the unresolved config document (`readRawConfig()`). */
export function readTodayStrip(raw: Record<string, unknown>, now = new Date().toISOString()): TodayStrip {
  const { mode, dailyCap } = submitPolicySummary(raw);
  return {
    appliedToday: readOr(() => submissionsOnDay(now), 0),
    dailyCap,
    submitMode: mode,
    nextCallLabel: readOr(() => nextCall({ now })?.label ?? null, null),
    placeholders: readOr(() => listCalendarPlaceholders({ activeOnly: true, limit: 5, now }), []).map((p) => ({
      id: p.id,
      contactName: p.contactName,
      organization: p.organization,
      windowLabel: p.windowLabel,
      status: p.status,
      signalKind: p.signalKind,
      gigKey: p.gigKey,
      prepContext: p.prepContext,
    })),
    staleHoldCount: readOr(() => {
      const { expired, automated } = countStaleCalendarPlaceholders({ now });
      return expired + automated;
    }, 0),
  };
}
