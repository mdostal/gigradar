import type { StoredIssue } from "@/lib/notify/issues";
import { sourceDisplayName, type OutageChannel } from "@/lib/notify/outages";
import { registerAllTrackers } from "@/lib/trackers/register-all";
import { getTracker, trackerSourceId } from "@/lib/trackers/tracker";
import { captureEligibleSourceIds } from "./capture-eligible";

/** What the one button on a "has stopped working" issue does. */
export interface OutageFix {
  sourceId: string;
  channel: OutageChannel;
  name: string;
  /** Set when signing in is the fix and gigradar can open the sign-in window. */
  signInSourceId: string | null;
  /** Set when the account is reconnected on a settings page. */
  connectPage: string | null;
}

const CHANNELS: readonly unknown[] = ["scan", "tracker", "mailbox"];

/** The fix for each outage issue, by issue id. Other issues have none. */
export function outageFixes(issues: StoredIssue[]): Record<string, OutageFix> {
  const fixes: Record<string, OutageFix> = {};
  let eligible: Set<string> | undefined;
  for (const issue of issues) {
    const { sourceId, channel, kind } = issue.context ?? {};
    if (typeof sourceId !== "string" || !CHANNELS.includes(channel)) continue;
    const at = channel as OutageChannel;
    let account = sourceId;
    if (at === "tracker") {
      registerAllTrackers();
      const tracker = getTracker(sourceId);
      if (tracker) account = trackerSourceId(tracker);
    }
    eligible ??= new Set(captureEligibleSourceIds());
    fixes[issue.id] = {
      sourceId, channel: at, name: sourceDisplayName(sourceId, at),
      signInSourceId: kind === "signed-out" && at !== "mailbox" && eligible.has(account) ? account : null,
      connectPage: kind === "signed-out" && at === "mailbox" ? "/settings#mail" : null,
    };
  }
  return fixes;
}
