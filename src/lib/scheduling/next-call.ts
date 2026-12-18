// The one call the Today strip names. A round on file (from a calendar
// invite, a mail or the owner) and a hold the owner confirmed are real
// events; a hold proposed from the wording of a mail is a guess, so it is
// named only when there is nothing real ahead (#464).
import { formatInZone } from "../apply/zoned-time.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { ROUND_TYPE_LABELS, type RoundType } from "../store/round-types.js";
import { listCalendarPlaceholders } from "./calendar-placeholders.js";

export interface NextCall {
  label: string;
  startsAt: string;
  /** False for a hold nobody has confirmed. */
  confirmed: boolean;
  source: "interview-round" | "placeholder";
}

/** How long a round with no end time is taken to last. */
const DEFAULT_ROUND_MS = 60 * 60_000;

/**
 * The next call not yet over at `now`: the soonest real one, else the
 * soonest unconfirmed hold. A round at an `expired` application still
 * counts: a scan sets that stage when the listing is taken down, which
 * employers often do while they interview.
 */
export function nextCall({ db = getDb(), now = new Date().toISOString() }: DbOption & { now?: string } = {}): NextCall | null {
  const nowMs = Date.parse(now);
  const rounds = db.prepare(`
    SELECT r.type, r.starts_at, r.ends_at, r.time_zone, g.title, g.company
    FROM interview_rounds r
    JOIN applications a ON a.gig_key = r.gig_key
    JOIN gigs g ON g.key = r.gig_key
    WHERE r.starts_at IS NOT NULL AND r.outcome IS NULL AND a.stage NOT IN ('rejected', 'withdrawn')
  `).all() as unknown as {
    type: RoundType; starts_at: string; ends_at: string | null; time_zone: string; title: string; company: string | null;
  }[];
  const real: NextCall[] = rounds
    .filter((r) => (r.ends_at ? Date.parse(r.ends_at) : Date.parse(r.starts_at) + DEFAULT_ROUND_MS) >= nowMs)
    .map((r) => ({
      label: `${r.company ?? r.title}, ${ROUND_TYPE_LABELS[r.type]} (${formatInZone(r.starts_at, r.time_zone)})`,
      startsAt: r.starts_at, confirmed: true, source: "interview-round",
    }));
  const guesses: NextCall[] = [];
  for (const hold of listCalendarPlaceholders({ db, activeOnly: true, now })) {
    const confirmed = hold.status === "confirmed";
    (confirmed ? real : guesses).push({
      label: `${hold.contactName} (${hold.windowLabel}${confirmed ? "" : ", unconfirmed"})`,
      startsAt: hold.startsAt, confirmed, source: "placeholder",
    });
  }
  const soonest = (calls: NextCall[]) => calls.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))[0];
  return soonest(real) ?? soonest(guesses) ?? null;
}
