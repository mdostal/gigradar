import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import type { ResumeOverride } from "../apply/resume-choice.js";

export function getResumeOverride(key: string, opts: DbOption = {}): ResumeOverride | undefined {
  return (opts.db ?? getDb()).prepare("SELECT resume_id AS resumeId FROM resume_overrides WHERE gig_key = ?")
    .get(key) as ResumeOverride | undefined;
}

export function listResumeOverrides(opts: DbOption = {}): Map<string, ResumeOverride> {
  const rows = (opts.db ?? getDb()).prepare("SELECT gig_key AS key, resume_id AS resumeId FROM resume_overrides")
    .all() as Array<{ key: string; resumeId: string }>;
  return new Map(rows.map(({ key, resumeId }) => [key, { resumeId }]));
}

export function setResumeOverride(key: string, resumeId: string | null, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  if (resumeId === null) {
    db.prepare("DELETE FROM resume_overrides WHERE gig_key = ?").run(key);
  } else {
    db.prepare(`INSERT INTO resume_overrides (gig_key, resume_id) VALUES (?, ?)
      ON CONFLICT(gig_key) DO UPDATE SET resume_id = excluded.resume_id`).run(key, resumeId);
  }
}
