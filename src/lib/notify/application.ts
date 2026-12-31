// Wording for "this application is stopped until you act" (PANT-4782). The
// apply loop, the stuck sweep and the submit runner can all notice the same
// stop; they share one key, so the person hears about each stop once, and
// about the next one as soon as this one is settled.
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { RaiseIssueInput } from "./issues.js";

/** "Role at Company", or a neutral phrase. Never the gig key. */
export function applicationName(gig: { role?: string | null; company?: string | null } | undefined): string {
  return gig?.role ? `${gig.role}${gig.company ? ` at ${gig.company}` : ""}` : "One of your applications";
}

export function applicationNameFor(gigKey: string, opts: DbOption = {}): string {
  const row = (opts.db ?? getDb()).prepare("SELECT title AS role, company FROM gigs WHERE key = ?").get(gigKey) as
    { role: string | null; company: string | null } | undefined;
  return applicationName(row);
}

export function needsAnswerNotice(gigKey: string, name: string, body: string): Exclude<RaiseIssueInput["notify"], false | undefined> {
  return {
    key: `application:${gigKey}`, kind: "needs-answer", subject: name, repeatAfterDays: 1, againAfterResolved: true,
    title: `Your application needs you: ${name}`, body, page: "/apply", action: "Finish it",
  };
}
