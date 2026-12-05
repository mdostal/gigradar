import { sendDesktopNotification } from "../lib/notify/desktop.js";
import { applyApplicationDueRules, listApplicationDue, type DueRules } from "../lib/store/application-due.js";
import type { DbOption } from "../lib/store/gigs.js";

export async function runDailyApplicationDue(
  rules: DueRules,
  now: number,
  notify: typeof sendDesktopNotification,
  opts: DbOption = {},
): Promise<void> {
  applyApplicationDueRules(rules, now, opts);
  const items = listApplicationDue(rules, now, opts);
  const upcoming = items.filter((item) => item.source && Date.parse(item.at) <= now + 48 * 3_600_000);
  const quiet = items.filter((item) => item.quiet || item.stage === "ghosted");
  const replies = items.filter((item) => item.kind === "needs-reply");
  if (upcoming.length + quiet.length + replies.length === 0) return;
  const titles = (matches: typeof items) => [...new Set(matches.map((item) => item.title))].slice(0, 3).join(", ");
  const body = [
    upcoming.length ? `${upcoming.length} due within 48 hours or overdue: ${titles(upcoming)}` : "",
    quiet.length ? `${quiet.length} gone quiet: ${titles(quiet)}` : "",
    replies.length ? `${replies.length} need a reply: ${titles(replies)}` : "",
  ].filter(Boolean).join("\n");
  await notify({ title: "GigRadar application follow-ups", body });
}
