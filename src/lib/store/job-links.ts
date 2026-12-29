// Cross-board aliases (#475). Some copies of a job share nothing a URL can
// show: a third-party recruiter reposts a marketplace's job on LinkedIn,
// and the repost names neither the marketplace listing nor an employer ATS
// job. When an agent or the owner knows two URLs are one job, linkJobUrls()
// stores that, and linkedJobIdentities() lets every later "have I applied
// to this already?" check follow the link, in either direction and through
// any chain of links.
import { jobIdentities } from "../apply/job-url.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

/**
 * Records that every URL given names one job. Nulls and non-URLs are
 * skipped. Returns how many new links were stored (0 when fewer than two
 * distinct identities were given, or all were already linked).
 */
export function linkJobUrls(urls: readonly (string | null | undefined)[], opts: DbOption & { now?: string } = {}): number {
  const ids = [...jobIdentities(...urls)];
  if (ids.length < 2) return 0;
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const insert = db.prepare("INSERT OR IGNORE INTO job_url_links (identity, linked, created_at) VALUES (?, ?, ?)");
    let added = 0;
    const [first, ...rest] = ids;
    for (const id of rest) {
      added += Number(insert.run(first!, id, now).changes);
      insert.run(id, first!, now);
    }
    return added;
  });
}

/** The identities given, plus every identity linked to them, directly or through other links. */
export function linkedJobIdentities(ids: Iterable<string>, opts: DbOption = {}): Set<string> {
  const db = opts.db ?? getDb();
  const next = db.prepare("SELECT linked FROM job_url_links WHERE identity = ?");
  const all = new Set(ids);
  const queue = [...all];
  while (queue.length > 0) {
    for (const row of next.all(queue.pop()!) as { linked: string }[]) {
      if (!all.has(row.linked)) {
        all.add(row.linked);
        queue.push(row.linked);
      }
    }
  }
  return all;
}

/**
 * Removes the links between the URLs given, both ways: an alias stored by
 * mistake. Links to other URLs stay. Returns how many links were removed.
 */
export function unlinkJobUrls(urls: readonly (string | null | undefined)[], opts: DbOption = {}): number {
  const ids = [...jobIdentities(...urls)];
  if (ids.length < 2) return 0;
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const remove = db.prepare("DELETE FROM job_url_links WHERE identity = ? AND linked = ?");
    let removed = 0;
    for (const a of ids) {
      for (const b of ids) {
        if (a < b) removed += Number(remove.run(a, b).changes) | Number(remove.run(b, a).changes);
      }
    }
    return removed;
  });
}
