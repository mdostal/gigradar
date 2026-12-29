import { ensureIntroSchema, saveIntro, reconcileIntro } from "./intro-evidence.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { ensurePeopleSchema, upsertPerson, type UpsertPersonInput } from "./people.js";
import { isValidTimeZone } from "../apply/zoned-time.js";
import { sameEvent, type EventIdentity } from "./event-match.js";

export const NETWORKING_KINDS = ["intro", "event", "community-post", "panel", "podcast-call", "career-fair"] as const;
/**
 * Kinds the In person tab lists (#727, #461): a local event, or a career fair /
 * employer hiring event. Both share the event columns, the matching and the stages.
 */
export const IN_PERSON_KINDS = ["event", "career-fair"] as const;
export type InPersonKind = (typeof IN_PERSON_KINDS)[number];
/** SQL list of IN_PERSON_KINDS, for `kind IN (...)`. */
export const IN_PERSON_KIND_SQL = IN_PERSON_KINDS.map((kind) => `'${kind}'`).join(", ");
const isInPersonKind = (kind: string): kind is InPersonKind => (IN_PERSON_KINDS as readonly string[]).includes(kind);

// A title that names a career fair or an employer hiring event. Matched on the
// title only: a mail or page that merely mentions hiring is not a fair.
const CAREER_FAIR_TITLE = /\b(?:career|job|jobs|hiring|employment|recruit(?:ing|ment)|internship|talent)\s+(?:fair|expo|fest|festival|day|event|open house|showcase)s?\b|\bhiring\s+(?:blitz|spree)\b|\bjob\s+fair\b/i;

/** True when a title names a career fair or a hiring event ("Spring Career Fair", "Hiring Event at ..."). */
export function looksLikeCareerFair(title: string): boolean {
  return CAREER_FAIR_TITLE.test(title);
}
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
  /** In person details (#727); only read for the In person kinds ("event", "career-fair"). */
  event?: EventDetails;
  /** Who recorded it, for the stage history. Default "source". */
  by?: StageActor;
}

export const STAGE_ACTORS = ["owner", "agent", "source"] as const;
export type StageActor = (typeof STAGE_ACTORS)[number];

export interface EventDetails {
  endsAt?: string | null;
  timeZone?: string | null;
  venue?: string | null;
  address?: string | null;
  organizer?: string | null;
  cost?: string | null;
  paid?: boolean | null;
  groupName?: string | null;
  notes?: string | null;
  /** The date is the event's own start, not when a mail arrived. Default true. */
  dateKnown?: boolean;
  /** It came from a calendar invite, so it is already in the owner's calendar. A parsed community feed is not. */
  fromCalendar?: boolean;
  /** Where the event is, when the source states it (schema.org geo, iCalendar GEO). Used for the radius. */
  lat?: number | null;
  lng?: number | null;
  /** Employers the source says attend (a career fair's exhibitors). Matches add to the list, never remove. */
  employers?: string[] | null;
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
  ensureEventSchema(db);
  initialized.add(db);
  return db;
}

// In person events (#727): extra columns on the same table, added in place so
// old rows keep every column they had. NULL means "not known" for all of them.
const EVENT_COLUMNS: ReadonlyArray<[string, string]> = [
  ["stage", "TEXT"], ["pass_reason", "TEXT"], ["ends_at", "TEXT"], ["time_zone", "TEXT"],
  ["venue", "TEXT"], ["address", "TEXT"], ["organizer", "TEXT"], ["cost", "TEXT"], ["paid", "INTEGER"],
  ["group_name", "TEXT"], ["notes", "TEXT"], ["date_known", "INTEGER"], ["from_calendar", "INTEGER"],
  // Career fairs (#461, PANT-3983): where it is and who attends.
  ["lat", "REAL"], ["lng", "REAL"], ["employers", "TEXT"],
];

function ensureEventSchema(db: ReturnType<typeof getDb>) {
  const addColumns = (table: string, columns: ReadonlyArray<[string, string]>) => {
    const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of columns) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    return have;
  };
  const had = addColumns("networking_opportunities", EVENT_COLUMNS);
  // Events recorded before #727: a date is the event's own unless the mail
  // sweep dated it by arrival. The sweep set a follow-up one day after the
  // start only when it read the start from a calendar invite.
  if (!had.has("date_known")) {
    db.exec(`UPDATE networking_opportunities SET date_known = CASE
      WHEN source_ref LIKE '["mail",%' AND coalesce(follow_up_at, '') <> strftime('%Y-%m-%dT%H:%M:%fZ', date, '+1 day') THEN 0
      ELSE 1 END WHERE kind = 'event'`);
  }
  addColumns("networking_people", [["note", "TEXT"], ["promised", "TEXT"]]);
  db.exec(`
    CREATE TABLE IF NOT EXISTS networking_stage_history (
      id INTEGER PRIMARY KEY,
      opportunity_id INTEGER NOT NULL REFERENCES networking_opportunities(id) ON DELETE CASCADE,
      stage TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL, note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_networking_stage_history ON networking_stage_history(opportunity_id, id);
    CREATE TABLE IF NOT EXISTS networking_aliases (
      source_ref TEXT PRIMARY KEY,
      opportunity_id INTEGER NOT NULL REFERENCES networking_opportunities(id) ON DELETE CASCADE,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS networking_groups (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
      url TEXT, schedule TEXT, notes TEXT
    );
  `);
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

/** Both coordinates, in range, or neither. */
function coordinates(event: EventDetails | undefined): { lat: number | null; lng: number | null } {
  const lat = event?.lat;
  const lng = event?.lng;
  return typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : { lat: null, lng: null };
}

/** Trimmed, de-duplicated (case aside) employer names as a JSON array, or null for none. */
export function employerList(names: readonly string[] | null | undefined, more: readonly string[] = []): string | null {
  const seen = new Map<string, string>();
  for (const name of [...more, ...(names ?? [])]) {
    const clean = typeof name === "string" ? name.trim().replace(/\s+/g, " ").slice(0, 200) : "";
    if (clean && !seen.has(clean.toLowerCase())) seen.set(clean.toLowerCase(), clean);
  }
  return seen.size ? JSON.stringify([...seen.values()].slice(0, 200)) : null;
}

/** The stored employers column as a list. */
export function readEmployers(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

function eventValues(event: EventDetails | undefined) {
  const text = (value: string | null | undefined) => value?.trim() ? value.trim().slice(0, 500) : null;
  return {
    ends_at: event?.endsAt ? new Date(event.endsAt).toISOString() : null,
    time_zone: event?.timeZone && isValidTimeZone(event.timeZone.trim()) ? event.timeZone.trim() : null,
    venue: text(event?.venue),
    address: text(event?.address),
    organizer: text(event?.organizer),
    cost: text(event?.cost),
    paid: event?.paid == null ? null : event.paid ? 1 : 0,
    group_name: text(event?.groupName),
    notes: event?.notes?.trim() ? event.notes.trim().slice(0, 4000) : null,
    date_known: event?.dateKnown === false ? 0 : 1,
    from_calendar: event?.fromCalendar ? 1 : null,
    ...coordinates(event),
    employers: employerList(event?.employers),
  };
}

/** The row this source ref was recorded as, directly or as a matched alias. */
function rowForRef(db: ReturnType<typeof open>, sourceRef: string) {
  return (db.prepare(`${select} WHERE source_ref = ?`).get(sourceRef)
    ?? db.prepare(`${select} WHERE id = (SELECT opportunity_id FROM networking_aliases WHERE source_ref = ?)`).get(sourceRef)) as
    unknown as Omit<NetworkingOpportunity, "people"> | undefined;
}

/** A known event that is the same as this one (event-match.ts), most recently added first. */
function matchingEvent(db: ReturnType<typeof open>, input: EventIdentity) {
  const rows = db.prepare(`SELECT id, url, title, date, coalesce(date_known, 0) AS dateKnown, venue, address FROM networking_opportunities
    WHERE kind IN (${IN_PERSON_KIND_SQL}) ORDER BY id DESC`).all() as Array<Omit<EventIdentity, "dateKnown"> & { id: number; dateKnown: number }>;
  return rows.find((row) => sameEvent(input, { ...row, dateKnown: row.dateKnown === 1 }))?.id;
}

/** Fill the event columns that are still empty. What the owner typed is never overwritten. */
function fillEmpty(db: ReturnType<typeof open>, id: number, values: ReturnType<typeof eventValues>, url: string | null, date: string) {
  // Employers are a list: a second source adds the names it knows. The two
  // coordinates move together, so a row never pairs one source's lat with another's lng.
  const { employers, lat, lng, ...rest } = values;
  const sets = Object.keys(rest).filter((key) => key !== "date_known" && rest[key as keyof typeof rest] !== null)
    .map((key) => `${key} = coalesce(${key}, :${key})`);
  db.prepare(`UPDATE networking_opportunities SET ${[...sets, "url = coalesce(url, :url)"].join(", ")} WHERE id = :id`)
    .run({ ...Object.fromEntries(Object.entries(rest).filter(([key, v]) => key !== "date_known" && v !== null)), url, id });
  if (lat !== null && lng !== null) {
    db.prepare("UPDATE networking_opportunities SET lat = ?, lng = ? WHERE id = ? AND (lat IS NULL OR lng IS NULL)").run(lat, lng, id);
  }
  if (employers) {
    const { employers: had } = db.prepare("SELECT employers FROM networking_opportunities WHERE id = ?").get(id) as { employers: string | null };
    db.prepare("UPDATE networking_opportunities SET employers = ? WHERE id = ?")
      .run(employerList(JSON.parse(employers) as string[], readEmployers(had)), id);
  }
  // A known start date replaces a mail's arrival date.
  if (values.date_known) {
    db.prepare("UPDATE networking_opportunities SET date = ?, date_known = 1 WHERE id = ? AND coalesce(date_known, 0) = 0").run(date, id);
  }
}

/** An event's stage read from the status and outcome the older tools write (#727). */
export function stageFromStatus(row: { status: string; outcome: string | null }): "found" | "went" | "followed-up" | "passed" {
  if (row.status === "dismissed") return "passed";
  if (row.status === "done") return row.outcome && row.outcome !== "met" ? "followed-up" : "went";
  return "found";
}

export function recordStageChange(db: ReturnType<typeof open>, id: number, stage: string, by: StageActor, note: string | null, at = new Date().toISOString()) {
  db.prepare("INSERT INTO networking_stage_history (opportunity_id, stage, at, by, note) VALUES (?, ?, ?, ?, ?)").run(id, stage, at, by, note);
}

export function recordNetworkingOpportunity(given: NetworkingInput, opts: DbOption = {}): NetworkingOpportunity & { merged?: boolean } {
  // An event whose title names a career fair or hiring event is stored as one (#461).
  const input: NetworkingInput = given.kind === "event" && looksLikeCareerFair(given.title) ? { ...given, kind: "career-fair" } : given;
  const date = new Date(input.date).toISOString();
  const defaultFollowUp = input.kind === "intro" ? date
    : isInPersonKind(input.kind) && input.people?.length ? new Date(Date.parse(date) + DAY).toISOString() : null;
  const followUpAt = input.followUpAt === undefined ? defaultFollowUp
    : input.followUpAt === null ? null : new Date(input.followUpAt).toISOString();
  const url = input.url ? new URL(input.url) : null;
  if (url && (!["https:", "http:"].includes(url.protocol) || url.username || url.password)) {
    throw new Error("Enter an HTTP or HTTPS link without credentials.");
  }
  const db = open(opts);
  return withTransaction(db, () => {
    const isEvent = isInPersonKind(input.kind);
    const values = eventValues(input.event);
    const link = db.prepare("INSERT OR IGNORE INTO networking_people (opportunity_id, person_id) VALUES (?, ?)");
    const linkPeople = (id: number) => {
      for (const person of input.people ?? []) link.run(id, upsertPerson(person, { db, skipNameMatch: input.kind === "intro" && !!person.handles?.length }).id);
    };
    if (isEvent) {
      const known = rowForRef(db, input.sourceRef);
      const matched = known ? undefined
        : matchingEvent(db, { url: url?.href ?? null, title: input.title, date, dateKnown: values.date_known === 1, venue: values.venue, address: values.address });
      if (known || matched) {
        const id = known?.id ?? matched!;
        if (matched) {
          db.prepare("INSERT OR IGNORE INTO networking_aliases (source_ref, opportunity_id, at) VALUES (?, ?, ?)")
            .run(input.sourceRef, id, new Date().toISOString());
          linkPeople(id);
        }
        fillEmpty(db, id, values, url?.href ?? null, date);
        // A source that knows it is a career fair makes the row one; nothing turns a fair back into a plain event.
        if (input.kind === "career-fair") db.prepare("UPDATE networking_opportunities SET kind = 'career-fair' WHERE id = ?").run(id);
        const row = db.prepare(`${select} WHERE id = ?`).get(id) as unknown as Omit<NetworkingOpportunity, "people">;
        return { ...withPeople(db, row), merged: true };
      }
    }
    const inserted = db.prepare(`INSERT INTO networking_opportunities (source_ref, kind, platform, title, date, url, follow_up_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(source_ref) DO NOTHING`).run(
      input.sourceRef, input.kind, input.platform, input.title, date, url?.href ?? null, followUpAt,
    );
    const row = db.prepare(`${select} WHERE source_ref = ?`).get(input.sourceRef) as unknown as Omit<NetworkingOpportunity, "people">;
    if (row.kind === "intro" && input.kind === "intro") saveIntro(db, row.id, input.platformLabel, input.people);
    if (inserted.changes) {
      linkPeople(row.id);
      if (isEvent) {
        db.prepare(`UPDATE networking_opportunities SET ${Object.keys(values).map((key) => `${key} = :${key}`).join(", ")} WHERE id = :id`)
          .run({ ...values, id: row.id });
        recordStageChange(db, row.id, "found", input.by ?? "source", null);
      }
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
    // An event's stage follows a status this tool set, unless the two still agree (#727).
    // Closing an event here closes its follow-up, so it is Followed up; reopening
    // a followed-up one puts it back at Went.
    // A row with no stage yet reads it from its status (stageFromStatus).
    const { stage: saved } = db.prepare("SELECT stage FROM networking_opportunities WHERE id = ?").get(id) as { stage: string | null };
    const stage = saved ?? stageFromStatus({ status, outcome });
    const derived = status === "done" ? "followed-up" : status === "dismissed" ? "passed" : stage === "followed-up" ? "went" : "found";
    const statusSet = input.status !== undefined || input.outcome !== undefined;
    if (isInPersonKind(row.kind) && statusSet && stage !== derived && !(status === "open" && ["found", "going", "went"].includes(stage))) {
      db.prepare(`UPDATE networking_opportunities SET stage = ?,
        pass_reason = CASE WHEN ? = 'passed' THEN coalesce(pass_reason, 'Dismissed with update_networking_opportunity') END WHERE id = ?`)
        .run(derived, derived, id);
      recordStageChange(db, id, derived, "agent", `Status set to ${status}`);
    }
    return withPeople(db, { ...row, status, outcome, gigKey, followUpAt });
  });
}

const actions: Record<Kind, string> = {
  intro: "Reply to the introduction",
  event: "Sign up for the event",
  "career-fair": "Sign up for the career fair",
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
