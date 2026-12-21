import { ensureIntroSchema, saveIntro, reconcileIntro } from "./intro-evidence.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { ensurePeopleSchema, upsertPerson, type UpsertPersonInput } from "./people.js";

export const NETWORKING_KINDS = ["intro", "event", "community-post", "panel", "podcast-call"] as const;
export const NETWORKING_STATUSES = ["open", "done", "dismissed"] as const;
export const NETWORKING_OUTCOMES = ["met", "no-reply", "lead", "application"] as const;

type Kind = (typeof NETWORKING_KINDS)[number];
type Status = (typeof NETWORKING_STATUSES)[number];
type Outcome = (typeof NETWORKING_OUTCOMES)[number];

export interface NetworkingInput {
  platformLabel?: string;
  sourceRef: string;
  kind: Kind;
  platform: string;
  title: string;
  date: string;
  url?: string;
  people?: UpsertPersonInput[];
  followUpAt?: string | null;
}

export interface NetworkingOpportunity {
  id: number;
  sourceRef: string;
  kind: Kind;
  platform: string;
  title: string;
  date: string;
  url: string | null;
  status: Status;
  outcome: Outcome | null;
  gigKey: string | null;
  followUpAt: string | null;
  people: { id: number; name: string }[];
}

const DAY = 86_400_000;
export const NETWORKING_WEEKLY_LIMIT = 3;
const initialized = new WeakSet<object>();

function open(opts: DbOption) {
  const db = opts.db ?? getDb();
  if (initialized.has(db)) return db;
  ensurePeopleSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS networking_opportunities (
      id INTEGER PRIMARY KEY, source_ref TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
      platform TEXT NOT NULL, title TEXT NOT NULL, date TEXT NOT NULL, url TEXT,
      follow_up_at TEXT, status TEXT NOT NULL DEFAULT 'open', outcome TEXT,
      gig_key TEXT REFERENCES applications(gig_key) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS networking_people (
      opportunity_id INTEGER NOT NULL REFERENCES networking_opportunities(id) ON DELETE CASCADE,
      person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      PRIMARY KEY (opportunity_id, person_id)
    );
    CREATE TABLE IF NOT EXISTS networking_suggestions (
      week TEXT NOT NULL,
      opportunity_id INTEGER NOT NULL REFERENCES networking_opportunities(id) ON DELETE CASCADE,
      PRIMARY KEY (week, opportunity_id)
    );
  `);
  ensureIntroSchema(db);
  initialized.add(db);
  return db;
}

const select = `SELECT id, source_ref AS sourceRef, kind, platform, title, date, url, status, outcome,
  gig_key AS gigKey, follow_up_at AS followUpAt FROM networking_opportunities`;

function withPeople(db: ReturnType<typeof open>, row: Omit<NetworkingOpportunity, "people">): NetworkingOpportunity {
  const people = db.prepare(`SELECT p.id, p.name FROM networking_people n JOIN people p ON p.id = n.person_id
    WHERE n.opportunity_id = ? ORDER BY p.name, p.id`).all(row.id) as NetworkingOpportunity["people"];
  return { ...row, people };
}

function review(db: ReturnType<typeof open>, row: Omit<NetworkingOpportunity, "people">, now: number) {
  const item = withPeople(db, row);
  const reconciliation = item.kind === "intro" ? reconcileIntro(db, item, now) : undefined;
  return { ...item, reconciliation };
}

export function listNetworkingOpportunities(opts: DbOption = {}) {
  const db = open(opts);
  const rows = db.prepare(`${select} ORDER BY date, id`).all() as unknown as Omit<NetworkingOpportunity, "people">[];
  return rows.map((row) => review(db, row, Date.now()));
}

export function recordNetworkingOpportunity(input: NetworkingInput, opts: DbOption = {}): NetworkingOpportunity {
  const date = new Date(input.date).toISOString();
  const defaultFollowUp = input.kind === "intro" ? date
    : input.kind === "event" && input.people?.length ? new Date(Date.parse(date) + DAY).toISOString() : null;
  const followUpAt = input.followUpAt === undefined ? defaultFollowUp
    : input.followUpAt === null ? null : new Date(input.followUpAt).toISOString();
  const url = input.url ? new URL(input.url) : null;
  if (url && (!["https:", "http:"].includes(url.protocol) || url.username || url.password)) {
    throw new Error("Enter an HTTP or HTTPS link without credentials.");
  }
  const db = open(opts);
  return withTransaction(db, () => {
    const inserted = db.prepare(`INSERT INTO networking_opportunities (source_ref, kind, platform, title, date, url, follow_up_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_ref) DO NOTHING`).run(
      input.sourceRef, input.kind, input.platform, input.title, date, url?.href ?? null, followUpAt,
    );
    const row = db.prepare(`${select} WHERE source_ref = ?`).get(input.sourceRef) as unknown as Omit<NetworkingOpportunity, "people">;
    if (row.kind === "intro" && input.kind === "intro") saveIntro(db, row.id, input.platformLabel, input.people);
    if (inserted.changes) {
      const link = db.prepare("INSERT OR IGNORE INTO networking_people (opportunity_id, person_id) VALUES (?, ?)");
      for (const person of input.people ?? []) link.run(row.id, upsertPerson(person, { db, skipNameMatch: input.kind === "intro" && !!person.handles?.length }).id);
    }
    return withPeople(db, row);
  });
}

export function updateNetworkingOpportunity(
  id: number,
  input: { status?: Status; outcome?: Outcome; gigKey?: string | null; followUpAt?: string | null },
  opts: DbOption = {},
): NetworkingOpportunity {
  const db = open(opts);
  return withTransaction(db, () => {
    const row = db.prepare(`${select} WHERE id = ?`).get(id) as unknown as Omit<NetworkingOpportunity, "people"> | undefined;
    if (!row) throw new Error(`No networking opportunity with id ${id}.`);
    const status = input.status ?? (input.outcome ? "done" : row.status);
    const followUpAt = typeof input.followUpAt === "string" ? new Date(input.followUpAt).toISOString()
      : input.followUpAt === null ? null : row.followUpAt;
    const outcome = input.outcome ?? row.outcome;
    const gigKey = input.gigKey === undefined ? row.gigKey : input.gigKey;
    db.prepare("UPDATE networking_opportunities SET status = ?, outcome = ?, gig_key = ?, follow_up_at = ? WHERE id = ?")
      .run(status, outcome, gigKey, followUpAt, id);
    return withPeople(db, { ...row, status, outcome, gigKey, followUpAt });
  });
}

const actions: Record<Kind, string> = {
  intro: "Reply to the introduction",
  event: "Sign up for the event",
  "community-post": "Reply to the community post",
  panel: "Respond to the panel invitation",
  "podcast-call": "Respond to the podcast invitation",
};

/** Reserve at most three suggestions per UTC Monday-to-Sunday week. Closed items keep their slots. */
export function weeklyNetworkingSuggestions(now = new Date(), opts: DbOption = {}) {
  const db = open(opts);
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const week = new Date(monday.getTime() - ((monday.getUTCDay() + 6) % 7) * DAY).toISOString();
  return withTransaction(db, () => {
    const { used } = db.prepare("SELECT count(*) AS used FROM networking_suggestions WHERE week = ?").get(week) as { used: number };
    const rows = db.prepare(`${select} WHERE status = 'open' AND url IS NOT NULL
      AND (kind IN ('intro', 'community-post') OR date >= ?)
      ORDER BY coalesce(follow_up_at, date), id`).all(week) as unknown as Omit<NetworkingOpportunity, "people">[];
    const reserved = new Set(db.prepare("SELECT opportunity_id FROM networking_suggestions WHERE week=?").all(week)
      .map(row => row.opportunity_id));
    let remaining = NETWORKING_WEEKLY_LIMIT - used;
    const suggestions = [];
    for (const row of rows) {
      if (!reserved.has(row.id) && remaining <= 0) continue;
      const item = review(db, row, now.getTime());
      const action = item.reconciliation ? item.reconciliation.action
        : row.kind === "community-post" && /\bnew (?:community )?member\b/i.test(row.title)
          ? "Welcome the new member" : actions[row.kind];
      if (!action) continue;
      if (!reserved.has(row.id)) {
        db.prepare("INSERT INTO networking_suggestions VALUES (?, ?)").run(week, row.id);
        remaining--;
      }
      suggestions.push({ ...item, action });
    }
    return suggestions;
  });
}

export function listNetworkingFollowUps(opts: DbOption = {}, now = Date.now()) {
  const db = open(opts);
  const rows = db.prepare(`${select} WHERE status = 'open' AND follow_up_at IS NOT NULL ORDER BY follow_up_at, id`)
    .all() as unknown as Array<Omit<NetworkingOpportunity, "people"> & { followUpAt: string }>;
  return rows.flatMap(row => {
    const { reconciliation } = review(db, row, now);
    if (reconciliation?.action === null) return [];
    return [{ ...row, title: reconciliation?.action && reconciliation.action !== actions.intro
      ? `${reconciliation.action}: ${row.title}` : row.title }];
  });
}

export function networkingDb(opts: DbOption) {
  return open(opts);
}
