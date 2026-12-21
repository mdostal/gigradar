import type { DatabaseSync } from "node:sqlite";
import { canonicalCompanyKey } from "../apply/dedupe.js";

export function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function employerKind(db: DatabaseSync, key: string) {
  if (!hasTable(db, "companies")) return "employer";
  const columns = new Set(db.prepare("PRAGMA table_info(companies)").all().map(row => row.name));
  const column = columns.has("key") ? "key" : "company_key";
  return columns.has("kind") && columns.has(column) &&
    db.prepare(`SELECT kind FROM companies WHERE ${column}=?`).get(key)?.kind === "agency" ? "agency" : "employer";
}

// Only the latest episode can own a slot. Multiple signals count once per gig.
export function companyOccupancy(db: DatabaseSync, companyKey: string, now: string, hours = 24) {
  const held = new Set<string>();
  const released = new Map<string, string>();
  if (hasTable(db, "apply_reservations")) {
    const rows = db.prepare(`SELECT r.gig_key,g.company FROM apply_reservations r JOIN gigs g ON g.key=r.gig_key
      WHERE r.state='live' AND r.expires_at > ? AND NOT EXISTS (SELECT 1 FROM applications WHERE gig_key=g.key)`).all(now);
    for (const row of rows) {
      if (canonicalCompanyKey(String(row.company ?? "")) === companyKey) held.add(String(row.gig_key));
    }
  }
  if (hasTable(db, "stuck_work")) {
    // Lease-only schemas cannot establish an episode's age. Keep the slot
    // until there is explicit release evidence, such as abandonment.
    const hasStart = db.prepare("PRAGMA table_info(stuck_work)").all().some(row => row.name === "episode_started_at");
    const rows = db.prepare(`SELECT s.gig_key,s.state,${hasStart ? "s.episode_started_at" : "NULL"} AS episode_started_at,
        s.lease_until,g.company,g.title
      FROM stuck_work s JOIN gigs g ON g.key=s.gig_key
      WHERE NOT EXISTS (SELECT 1 FROM applications WHERE gig_key=g.key)
      ORDER BY episode_started_at DESC`).all();
    const seen = new Set<string>();
    for (const row of rows) {
      const key = String(row.gig_key);
      if (seen.has(key) || canonicalCompanyKey(String(row.company ?? "")) !== companyKey) continue;
      seen.add(key);
      const state = String(row.state);
      if (state === "submitted" || state === "refused") continue;
      const expired = row.episode_started_at != null && Date.parse(now) - Date.parse(String(row.episode_started_at)) > hours * 3_600_000;
      const leased = (state === "reopened" || state === "owner-cleared") && Date.parse(String(row.lease_until)) > Date.parse(now);
      if (state === "abandoned" || (expired && !leased)) {
        held.delete(key);
        released.set(key, String(row.title));
      } else held.add(key);
    }
  }
  return { held, released };
}
