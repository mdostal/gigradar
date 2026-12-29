// The state of one gig's slot. Kept apart from apply-reservations.ts, which
// loads the queue and its policies: gigs.ts needs this without a module cycle.
import type { DatabaseSync } from "node:sqlite";

export function finishReservation(db: DatabaseSync, key: string, state: "consumed" | "released") {
  db.prepare("UPDATE apply_reservations SET state=? WHERE gig_key=? AND state='live'").run(state, key);
}

export function hasLiveReservation(db: DatabaseSync, gigKey: string, now: string): boolean {
  return db.prepare("SELECT 1 FROM apply_reservations WHERE gig_key=? AND state='live' AND expires_at>?").get(gigKey, now) !== undefined;
}
