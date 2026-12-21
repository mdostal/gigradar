import { inboxPriority } from "../inbox/priority.js";
import type { DbOption } from "../store/gigs.js";
import { platformRuns } from "../store/platform-runs.js";
import { listUnifiedInbox } from "../store/unified-inbox.js";
import { localDay } from "./settings.js";

/** Owner-wide, like session alerts. Read live triage even when a line's top list is cached. */
export function platformBrief(now: Date, timezone: string, opts: DbOption = {}) {
  const actions = listUnifiedInbox({ summaryOnly: true, triage: ["needs-action"], now: now.toISOString() }, opts)
    .filter(t => t.source !== "email")
    .sort(inboxPriority)
    .map(({ id, source, category, urgency, subject, deepLink }) => ({ id, source, category, urgency, subject, deepLink }));
  return {
    title: "Platform inboxes & action required",
    actions,
    runs: platformRuns(localDay(now, timezone), opts),
  };
}
