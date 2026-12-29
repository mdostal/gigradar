// The "check this" list for local openings (PANT-3982): things a local
// employer page showed that are not a usable opening, so they never become
// a Gig. A posting with no page of its own, a careers page with no posting
// data, a page robots.txt closes to gigradar. The owner checks each one by
// hand and dismisses it.
//
// Like warm-leads.ts, this module creates its own table on first use.
import type { DatabaseSync } from "node:sqlite";

import type { LocalLead } from "../local-openings/job-posting.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

const initialized = new WeakSet<DatabaseSync>();

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  if (initialized.has(db)) return db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_leads (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      key         TEXT NOT NULL UNIQUE,
      title       TEXT NOT NULL,
      company     TEXT,
      page_url    TEXT NOT NULL,
      reason      TEXT NOT NULL,
      adapter     TEXT NOT NULL,
      category    TEXT,
      address     TEXT,
      first_seen  TEXT NOT NULL,
      last_seen   TEXT NOT NULL,
      state       TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'dismissed'))
    );
    CREATE INDEX IF NOT EXISTS local_leads_state ON local_leads(state, last_seen);
  `);
  initialized.add(db);
  return db;
}

export interface StoredLocalLead extends LocalLead {
  id: number;
  firstSeen: string;
  lastSeen: string;
  state: "open" | "dismissed";
}

type Row = {
  id: number; key: string; title: string; company: string | null; page_url: string; reason: string;
  adapter: string; category: string | null; address: string | null; first_seen: string; last_seen: string; state: string;
};

const toLead = (r: Row): StoredLocalLead => ({
  id: r.id,
  key: r.key,
  title: r.title,
  company: r.company,
  pageUrl: r.page_url,
  reason: r.reason,
  adapter: r.adapter,
  category: r.category as LocalLead["category"],
  address: r.address,
  firstSeen: r.first_seen,
  lastSeen: r.last_seen,
  state: r.state === "dismissed" ? "dismissed" : "open",
});

/**
 * Keeps each lead once by its key. A lead seen again updates its reason and
 * last-seen time and keeps its state: a dismissed lead stays dismissed.
 */
export function recordLocalLeads(leads: readonly LocalLead[], opts: DbOption & { now?: string } = {}): { added: number; seenAgain: number } {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  let added = 0;
  let seenAgain = 0;
  const find = db.prepare("SELECT id FROM local_leads WHERE key = ?");
  const insert = db.prepare(`INSERT INTO local_leads (key, title, company, page_url, reason, adapter, category, address, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const update = db.prepare("UPDATE local_leads SET title = ?, company = ?, reason = ?, adapter = ?, category = ?, address = ?, last_seen = ? WHERE id = ?");
  withTransaction(db, () => {
    for (const lead of leads) {
      const row = find.get(lead.key) as { id: number } | undefined;
      if (row) {
        update.run(lead.title, lead.company, lead.reason, lead.adapter, lead.category, lead.address, now, row.id);
        seenAgain++;
      } else {
        insert.run(lead.key, lead.title, lead.company, lead.pageUrl, lead.reason, lead.adapter, lead.category, lead.address, now, now);
        added++;
      }
    }
  });
  return { added, seenAgain };
}

export function listLocalLeads(opts: DbOption & { includeDismissed?: boolean; limit?: number } = {}): StoredLocalLead[] {
  const db = open(opts);
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 1000));
  const rows = db.prepare(`SELECT * FROM local_leads ${opts.includeDismissed ? "" : "WHERE state = 'open'"} ORDER BY last_seen DESC, id DESC LIMIT ?`)
    .all(limit) as Row[];
  return rows.map(toLead);
}

/** Marks a lead checked. Returns false when no lead has that id. */
export function dismissLocalLead(id: number, opts: DbOption = {}): boolean {
  const db = open(opts);
  return Number(db.prepare("UPDATE local_leads SET state = 'dismissed' WHERE id = ?").run(id).changes) > 0;
}
