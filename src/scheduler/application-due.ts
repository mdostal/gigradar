import { platformBrief } from "../lib/daily/platform-brief.js";
import { sendDesktopNotification } from "../lib/notify/desktop.js";
import { applyApplicationDueRules, listApplicationDue, type DueRules } from "../lib/store/application-due.js";
import type { DbOption } from "../lib/store/gigs.js";
import type { AssessmentPolicyContext } from "../lib/store/assessments.js";

export async function runDailyApplicationDue(
  rules: DueRules,
  now: number,
  notify: typeof sendDesktopNotification,
  opts: DbOption & AssessmentPolicyContext = {},
): Promise<void> {
  applyApplicationDueRules(rules, now, opts);
  const items = listApplicationDue(rules, now, opts);
  const upcoming = items.filter((item) => item.source && item.at && Date.parse(item.at) <= now + 48 * 3_600_000);
  const quiet = items.filter((item) => item.kind === "waiting" && (item.quiet || item.stage === "ghosted"));
  const replies = items.filter((item) => item.kind === "needs-reply");
  const section = platformBrief(new Date(now), opts.timezone ?? "UTC", opts);
  const portal = [
    ...section.actions.slice(0, 3).map(a => a.source + " · " + a.category),
    ...section.runs.filter(r => r.outcome !== "read").map(r => r.platform + " · " + (r.authState === "ok" ? r.outcome : r.authState ?? r.outcome)),
  ];
  const hasDue = upcoming.length + quiet.length + replies.length > 0;
  if (!hasDue && !portal.length) return;
  const counts = [
    upcoming.length ? `${upcoming.length} due within 48 hours or overdue` : "",
    quiet.length ? `${quiet.length} gone quiet` : "",
    replies.length ? `${replies.length} need a reply` : "",
  ].filter(Boolean).join(" · ");
  const titles = (matches: typeof items) => [...new Set(matches.map((item) => item.title))].slice(0, 3).join(", ");
  const body = [
    hasDue && `${counts}. ${titles([...upcoming, ...quiet, ...replies])}`,
    (portal.length || section.runs.length) && section.title + "\n" + (portal.join(", ") || "No actions"),
  ].filter(Boolean).join("\n");
  await notify({ title: hasDue ? "GigRadar application follow-ups" : "GigRadar inbox", body });
}
