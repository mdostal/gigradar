// What happened on one line of work since a given time (PANT-1910):
// applications sent, replies and rejections. Read from the application
// ledger and its stage history.
import { listApplicationLedger, listStageHistory } from "../store/applications.js";
import type { ApplicationStage } from "../store/application-stages.js";
import type { DbOption } from "../store/gigs.js";
import type { StoredGig } from "../store/types.js";

export interface DailyActivityEntry {
  gigKey: string;
  title: string;
  company?: string;
  at: string;
  /** For a reply or rejection: the stage the application moved to. */
  stage?: ApplicationStage;
}

export interface DailyActivity {
  since: string;
  sent: DailyActivityEntry[];
  replies: DailyActivityEntry[];
  rejections: DailyActivityEntry[];
}

/** A move to one of these is the employer answering. */
const REPLY_STAGES: ReadonlySet<ApplicationStage> = new Set(["viewed", "assessment", "screen", "proposed", "interview", "offer"]);

export function listDailyActivity(
  input: { sinceMs: number; gigs: StoredGig[]; inLine: (gigKey: string) => boolean },
  opts: DbOption = {},
): DailyActivity {
  const byKey = new Map(input.gigs.map((g) => [g.key, g]));
  const entry = (gigKey: string, at: string, stage?: ApplicationStage): DailyActivityEntry | undefined => {
    const gig = byKey.get(gigKey);
    if (!gig || !input.inLine(gigKey)) return undefined;
    return { gigKey, title: gig.title, ...(gig.company ? { company: gig.company } : {}), at, ...(stage ? { stage } : {}) };
  };
  const recent = (at: string) => Date.parse(at) >= input.sinceMs;
  const newestFirst = (a: DailyActivityEntry, b: DailyActivityEntry) => b.at.localeCompare(a.at) || a.gigKey.localeCompare(b.gigKey);

  const sent = listApplicationLedger(opts)
    // An application only seen on a board has no real send time.
    .filter((a) => a.dateKnown && recent(a.submittedAt))
    .flatMap((a) => entry(a.gigKey, a.submittedAt) ?? []);

  const replies: DailyActivityEntry[] = [];
  const rejections: DailyActivityEntry[] = [];
  for (const h of listStageHistory({}, opts)) {
    if (h.kind !== "stage" || !recent(h.at)) continue;
    const e = entry(h.gigKey, h.at, h.toStage);
    if (!e) continue;
    if (h.toStage === "rejected") rejections.push(e);
    else if (REPLY_STAGES.has(h.toStage)) replies.push(e);
  }

  return {
    since: new Date(input.sinceMs).toISOString(),
    sent: sent.sort(newestFirst),
    replies: replies.sort(newestFirst),
    rejections: rejections.sort(newestFirst),
  };
}
