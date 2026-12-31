import { platformBrief } from "../lib/daily/platform-brief.js";
import { recordNotificationEvent } from "../lib/notify/events.js";
import { localDay } from "../lib/daily/settings.js";
import { platformLabel } from "../lib/metrics/platform-label.js";
import { applyApplicationDueRules, listApplicationDue, type DueRules } from "../lib/store/application-due.js";
import type { DbOption } from "../lib/store/gigs.js";
import type { AssessmentPolicyContext } from "../lib/store/assessments.js";

export async function runDailyApplicationDue(
  rules: DueRules,
  now: number,
  opts: DbOption & AssessmentPolicyContext = {},
): Promise<void> {
  applyApplicationDueRules(rules, now, opts);
  const items = listApplicationDue(rules, now, opts);
  const upcoming = items.filter((item) => item.source && item.at && Date.parse(item.at) <= now + 48 * 3_600_000);
  const quiet = items.filter((item) => item.kind === "waiting" && (item.quiet || item.stage === "ghosted"));
  const replies = items.filter((item) => item.kind === "needs-reply");
  const section = platformBrief(new Date(now), opts.timezone ?? "UTC", opts);
  // Boards whose own inbox holds something to do. A board that could not be read is an outage, not a follow-up.
  const portals = [...new Set(section.actions.map((a) => platformLabel(a.source)))];
  const hasDue = upcoming.length + quiet.length + replies.length > 0;
  if (!hasDue && !portals.length) return;
  const counts = [
    upcoming.length ? `${upcoming.length} due within 48 hours or overdue` : "",
    quiet.length ? `${quiet.length} gone quiet` : "",
    replies.length ? `${replies.length} need a reply` : "",
    portals.length ? `something to do on ${portals.slice(0, 3).join(", ")}` : "",
  ].filter(Boolean).join(", ");
  const titles = [...new Set([...upcoming, ...quiet, ...replies].map((item) => item.title))].slice(0, 3).join(", ");
  recordNotificationEvent({
    key: `follow-up:${localDay(new Date(now), opts.timezone ?? "UTC")}`, kind: "follow-up",
    title: `Follow-ups: ${counts}`, body: titles ? `${titles}. A short message can revive them.` : "Open the inbox to see what is waiting.",
    ...(hasDue ? {} : { page: "/inbox", action: "Open the inbox" }),
  }, { db: opts.db, now: new Date(now).toISOString() });
}
