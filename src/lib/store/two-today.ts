// What "Two for today" keeps (PANT-4817, docs/two-for-today.md): dated events
// about companies, the people they concern, the requests picked from them, and
// who may not be written to. No function here sends anything.
import type { DatabaseSync } from "node:sqlite";
import { companyMemoryKey, ensurePeopleSchema, getPerson } from "./people.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export type NowOption = DbOption & { now?: string };

export const EVENT_KINDS = ["funding", "launch", "leadership", "change", "hiring", "post", "other"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
export const PURPOSES = ["daily", "application", "held"] as const;
export type Purpose = (typeof PURPOSES)[number];
export const REQUEST_STATUSES = [
  "suggested", "approved", "sent", "accepted", "welcome-ready", "welcome-approved", "welcomed", "replied", "later", "declined", "skipped",
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
export const HOLD_KINDS = ["reserved", "taken", "wait", "no"] as const;
export type HoldKind = (typeof HOLD_KINDS)[number];

const TABLES = `
  CREATE TABLE IF NOT EXISTS two_events (
    id INTEGER PRIMARY KEY, company TEXT NOT NULL, company_key TEXT NOT NULL,
    kind TEXT NOT NULL, headline TEXT NOT NULL, quote TEXT NOT NULL,
    source_url TEXT, source_name TEXT NOT NULL,
    occurred_on TEXT,                 -- YYYY-MM-DD as the source states it; NULL is never picked
    provider TEXT NOT NULL, external_ref TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_two_events_day ON two_events(occurred_on);
  CREATE TABLE IF NOT EXISTS two_event_people (
    event_id INTEGER NOT NULL REFERENCES two_events(id) ON DELETE CASCADE,
    person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    why TEXT NOT NULL, author INTEGER NOT NULL DEFAULT 0, shared_connection TEXT,
    PRIMARY KEY (event_id, person_id)
  );
  CREATE TABLE IF NOT EXISTS two_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- never used again: an open page may still name a deleted suggestion
    day TEXT NOT NULL, purpose TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'connection',
    event_id INTEGER REFERENCES two_events(id) ON DELETE SET NULL, gig_key TEXT,
    person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE, person_why TEXT NOT NULL,
    second_person_id INTEGER REFERENCES people(id) ON DELETE SET NULL, second_why TEXT, shared_connection TEXT,
    offer_id TEXT, role_group TEXT, score INTEGER, reasons TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'suggested', variant TEXT NOT NULL, note TEXT NOT NULL,
    approved_text TEXT, approved_at TEXT, sent_at TEXT, accepted_at TEXT, welcome_due_at TEXT,
    welcome TEXT, welcome_approved_text TEXT, welcome_approved_at TEXT, read_again_at TEXT, welcomed_at TEXT,
    replied_at TEXT, later_until TEXT, call_at TEXT, work_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_two_requests_person ON two_requests(person_id);
  CREATE INDEX IF NOT EXISTS idx_two_requests_day ON two_requests(day);
  CREATE TABLE IF NOT EXISTS two_runners_up (
    day TEXT NOT NULL, event_id INTEGER NOT NULL REFERENCES two_events(id) ON DELETE CASCADE,
    score INTEGER, why_not TEXT NOT NULL, PRIMARY KEY (day, event_id)
  );
  CREATE TABLE IF NOT EXISTS two_days (day TEXT PRIMARY KEY, picked_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS two_holds (
    id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, holder TEXT NOT NULL, until TEXT, created_at TEXT NOT NULL, ended_at TEXT,
    given INTEGER NOT NULL DEFAULT 0  -- 1 when the door handed them out, with their address
  );
  CREATE INDEX IF NOT EXISTS idx_two_holds_person ON two_holds(person_id);
  CREATE TABLE IF NOT EXISTS two_outside_requests (
    week TEXT NOT NULL, sender TEXT NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY (week, sender)
  );
  -- Other names a source gave for somebody we know by their profile. The check looks for all of them.
  CREATE TABLE IF NOT EXISTS two_person_names (
    person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE, name TEXT NOT NULL, PRIMARY KEY (person_id, name)
  );
  -- Who is who at a company. Names and roles stay in people, so erasing a person takes them off the chart too.
  CREATE TABLE IF NOT EXISTS two_maps (
    company_key TEXT PRIMARY KEY, company TEXT NOT NULL, map_url TEXT, source TEXT NOT NULL, by_hand INTEGER NOT NULL,
    as_of TEXT, left_out INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS two_map_people (
    company_key TEXT NOT NULL REFERENCES two_maps(company_key) ON DELETE CASCADE,
    person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    boss_id INTEGER REFERENCES people(id) ON DELETE SET NULL, boss_guessed INTEGER NOT NULL DEFAULT 0,
    leads TEXT, owns TEXT, decides TEXT,  -- 'stated', 'guessed' or NULL
    introduces INTEGER NOT NULL DEFAULT 0, known_through TEXT, PRIMARY KEY (company_key, person_id)
  );
  CREATE TABLE IF NOT EXISTS two_provider_actions (
    id INTEGER PRIMARY KEY, day TEXT NOT NULL, provider TEXT NOT NULL, tool TEXT NOT NULL, actions INTEGER NOT NULL, at TEXT NOT NULL
  );
`;

const initialized = new WeakSet<DatabaseSync>();

export function openTwoToday(opts: DbOption = {}): DatabaseSync {
  const db = opts.db ?? getDb();
  if (initialized.has(db)) return db;
  ensurePeopleSchema(db);
  db.exec(TABLES);
  initialized.add(db);
  return db;
}

export const nowOf = (opts: { now?: string }) => opts.now ?? new Date().toISOString();

/** One line of outside text: no line breaks, no control characters. */
export const oneLine = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").replace(/\s+/g, " ").trim();

export function isRealDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}

function webLink(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export interface EventPerson { personId: number; why: string; author?: boolean; sharedConnection?: string | null }
export interface EventInput {
  company: string;
  kind: EventKind;
  /** What happened, in one line. */
  headline: string;
  /** The exact words of the source. */
  quote: string;
  sourceUrl?: string | null;
  sourceName: string;
  /** The day the source gives, YYYY-MM-DD. */
  occurredOn?: string | null;
  provider: string;
  /** The provider's own id. Default: the link, company, kind, headline and date. */
  externalRef?: string;
  people?: EventPerson[];
}
export interface TwoEvent {
  id: number; company: string; companyKey: string; kind: EventKind; headline: string; quote: string;
  sourceUrl: string | null; sourceName: string; occurredOn: string | null; provider: string; createdAt: string;
}

const EVENT_COLUMNS = `id, company, company_key AS companyKey, kind, headline, quote, source_url AS sourceUrl, source_name AS sourceName,
  occurred_on AS occurredOn, provider, created_at AS createdAt`;

/** Stores events. The same one again only adds people to it. An event without a link or a date is kept but never picked. */
export function recordEvents(inputs: EventInput[], opts: NowOption = {}): Array<{ id: number; created: boolean; usable: boolean }> {
  const db = openTwoToday(opts);
  const now = nowOf(opts);
  return withTransaction(db, () => inputs.map((input) => {
    const company = oneLine(input.company).slice(0, 200);
    const headline = oneLine(input.headline).slice(0, 300);
    const quote = input.quote.trim().slice(0, 2000);
    const companyKey = companyMemoryKey(company);
    if (!companyKey || !headline || !quote) throw new Error("An event needs a company, a headline and the exact words of its source.");
    if (!EVENT_KINDS.includes(input.kind)) throw new Error(`"${input.kind}" is not a kind of event`);
    const sourceUrl = webLink(input.sourceUrl);
    const occurredOn = input.occurredOn && isRealDay(input.occurredOn) ? input.occurredOn : null;
    const ref = `${input.provider}:${input.externalRef ?? JSON.stringify([sourceUrl ?? quote, companyKey, input.kind, headline, occurredOn])}`;
    // One page can carry several events (a careers page), so the link alone does not make two events the same.
    const known = db.prepare(`SELECT id FROM two_events WHERE external_ref = ? OR (source_url = ? AND company_key = ? AND kind = ?
      AND (occurred_on = ? OR (headline = ? AND (occurred_on IS NULL OR ? IS NULL)))) ORDER BY external_ref = ? DESC, id LIMIT 1`)
      .get(ref, sourceUrl, companyKey, input.kind, occurredOn, headline, occurredOn, ref) as { id: number } | undefined;
    const id = known?.id ?? Number(db.prepare(`INSERT INTO two_events (company, company_key, kind, headline, quote, source_url, source_name, occurred_on, provider, external_ref, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(company, companyKey, input.kind, headline, quote, sourceUrl, oneLine(input.sourceName).slice(0, 200), occurredOn, input.provider, ref, now).lastInsertRowid);
    // A link or date that was missing before may be known now.
    if (known) db.prepare("UPDATE two_events SET source_url = COALESCE(source_url, ?), occurred_on = COALESCE(occurred_on, ?) WHERE id = ?").run(sourceUrl, occurredOn, id);
    for (const person of input.people ?? []) {
      db.prepare(`INSERT INTO two_event_people (event_id, person_id, why, author, shared_connection) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (event_id, person_id) DO UPDATE SET why = excluded.why, author = MAX(author, excluded.author), shared_connection = COALESCE(excluded.shared_connection, shared_connection)`)
        .run(id, person.personId, oneLine(person.why).slice(0, 300), person.author ? 1 : 0, person.sharedConnection ? oneLine(person.sharedConnection).slice(0, 200) : null);
    }
    return { id, created: !known, usable: getEvent(id, { db })!.sourceUrl !== null && getEvent(id, { db })!.occurredOn !== null };
  }));
}

export function addPersonName(personId: number, name: string, opts: DbOption = {}): void {
  openTwoToday(opts).prepare("INSERT OR IGNORE INTO two_person_names (person_id, name) VALUES (?, ?)").run(personId, oneLine(name).slice(0, 200));
}

export function getEvent(id: number, opts: DbOption = {}): TwoEvent | undefined {
  return openTwoToday(opts).prepare(`SELECT ${EVENT_COLUMNS} FROM two_events WHERE id = ?`).get(id) as unknown as TwoEvent | undefined;
}

/** Events with a link and a date in the range, newest first. */
export function datedEvents(from: string, to: string, opts: DbOption = {}): TwoEvent[] {
  return openTwoToday(opts).prepare(`SELECT ${EVENT_COLUMNS} FROM two_events
    WHERE source_url IS NOT NULL AND occurred_on BETWEEN ? AND ? ORDER BY occurred_on DESC, id`).all(from, to) as unknown as TwoEvent[];
}

export const listEventsOf = (ids: number[], opts: DbOption = {}): TwoEvent[] => ids.map((id) => getEvent(id, opts)!);

/** How many events since `from` cannot be used, because no link or no date is known. */
export function eventsWithoutSource(from: string, opts: DbOption = {}): number {
  return Number(openTwoToday(opts).prepare("SELECT COUNT(*) AS n FROM two_events WHERE (source_url IS NULL OR occurred_on IS NULL) AND created_at >= ?").get(from)!.n);
}

export function eventPeople(eventId: number, opts: DbOption = {}): Array<{ personId: number; why: string; author: boolean; sharedConnection: string | null }> {
  return openTwoToday(opts).prepare("SELECT person_id AS personId, why, author, shared_connection AS sharedConnection FROM two_event_people WHERE event_id = ? ORDER BY person_id").all(eventId)
    .map((row) => ({ ...(row as { personId: number; why: string; sharedConnection: string | null }), author: row.author === 1 }));
}

export type Claim = "stated" | "guessed" | null;
export interface MapPerson {
  personId: number; bossId: number | null; bossGuessed: boolean;
  leads: Claim; owns: Claim; decides: Claim; introduces: boolean; knownThrough: string | null;
}
export interface CompanyMap {
  company: string; mapUrl: string | null; source: string; byHand: boolean;
  /** The day the source shows, YYYY-MM-DD. */
  asOf: string | null;
  /** People the source has beyond what was read. */
  leftOut: number;
  updatedAt: string; people: MapPerson[];
}

const secureLink = (value: string | null) => { const link = webLink(value); return link?.startsWith("https:") ? link : null; };

/** Replaces the chart of a company. A provider never replaces one made by hand; it only adds a missing link to it. */
export function saveCompanyMap(map: Omit<CompanyMap, "updatedAt">, opts: NowOption = {}): boolean {
  const db = openTwoToday(opts);
  const key = companyMemoryKey(map.company);
  if (!key) throw new Error("A chart needs a company.");
  const mapUrl = secureLink(map.mapUrl);
  return withTransaction(db, () => {
    if (!map.byHand && companyMap(map.company, { db })?.byHand) {
      db.prepare("UPDATE two_maps SET map_url = COALESCE(map_url, ?) WHERE company_key = ?").run(mapUrl, key);
      return false;
    }
    db.prepare("DELETE FROM two_map_people WHERE company_key = ?").run(key);
    db.prepare("DELETE FROM two_maps WHERE company_key = ?").run(key);
    db.prepare("INSERT INTO two_maps (company_key, company, map_url, source, by_hand, as_of, left_out, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(key, oneLine(map.company).slice(0, 200), mapUrl, oneLine(map.source).slice(0, 200), map.byHand ? 1 : 0, map.asOf && isRealDay(map.asOf) ? map.asOf : null, map.leftOut, nowOf(opts));
    const add = db.prepare("INSERT INTO two_map_people (company_key, person_id, boss_id, boss_guessed, leads, owns, decides, introduces, known_through) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const row of map.people) {
      add.run(key, row.personId, row.bossId, row.bossGuessed ? 1 : 0, row.leads, row.owns, row.decides, row.introduces ? 1 : 0, row.knownThrough ? oneLine(row.knownThrough).slice(0, 200) : null);
    }
    return true;
  });
}

export function companyMap(company: string, opts: DbOption = {}): CompanyMap | null {
  const db = openTwoToday(opts);
  const key = companyMemoryKey(company);
  const row = db.prepare("SELECT company, map_url AS mapUrl, source, by_hand AS byHand, as_of AS asOf, left_out AS leftOut, updated_at AS updatedAt FROM two_maps WHERE company_key = ?").get(key) as unknown as Omit<CompanyMap, "people" | "byHand"> & { byHand: number } | undefined;
  if (!row) return null;
  const people = db.prepare(`SELECT person_id AS personId, boss_id AS bossId, boss_guessed AS bossGuessed, leads, owns, decides, introduces, known_through AS knownThrough
    FROM two_map_people WHERE company_key = ? ORDER BY rowid`).all(key) as unknown as Array<Omit<MapPerson, "bossGuessed" | "introduces"> & { bossGuessed: number; introduces: number }>;
  return { ...row, byHand: row.byHand === 1, people: people.map((item) => ({ ...item, bossGuessed: item.bossGuessed === 1, introduces: item.introduces === 1 })) };
}

export interface TwoRequest {
  id: number; day: string; purpose: Purpose; channel: "connection" | "direct-message"; eventId: number | null; gigKey: string | null;
  personId: number; personWhy: string; secondPersonId: number | null; secondWhy: string | null; sharedConnection: string | null;
  offerId: string | null; roleGroup: string | null; score: number | null; reasons: string[]; status: RequestStatus; variant: string; note: string;
  approvedText: string | null; approvedAt: string | null; sentAt: string | null; acceptedAt: string | null; welcomeDueAt: string | null;
  welcome: string | null; welcomeApprovedText: string | null; welcomeApprovedAt: string | null; readAgainAt: string | null; welcomedAt: string | null;
  repliedAt: string | null; laterUntil: string | null; callAt: string | null; workAt: string | null; createdAt: string; updatedAt: string;
}
const COLUMNS: Record<keyof TwoRequest, string> = {
  id: "id", day: "day", purpose: "purpose", channel: "channel", eventId: "event_id", gigKey: "gig_key", personId: "person_id", personWhy: "person_why",
  secondPersonId: "second_person_id", secondWhy: "second_why", sharedConnection: "shared_connection", offerId: "offer_id", roleGroup: "role_group",
  score: "score", reasons: "reasons", status: "status", variant: "variant", note: "note", approvedText: "approved_text", approvedAt: "approved_at",
  sentAt: "sent_at", acceptedAt: "accepted_at", welcomeDueAt: "welcome_due_at", welcome: "welcome", welcomeApprovedText: "welcome_approved_text",
  welcomeApprovedAt: "welcome_approved_at", readAgainAt: "read_again_at", welcomedAt: "welcomed_at", repliedAt: "replied_at", laterUntil: "later_until",
  callAt: "call_at", workAt: "work_at", createdAt: "created_at", updatedAt: "updated_at",
};
const SELECT = `SELECT ${Object.entries(COLUMNS).map(([key, column]) => `${column} AS ${key}`).join(", ")} FROM two_requests`;
const toRequest = (row: unknown) => ({ ...(row as TwoRequest), reasons: JSON.parse((row as { reasons: string }).reasons) as string[] });

export function getRequest(id: number, opts: DbOption = {}): TwoRequest | undefined {
  const row = openTwoToday(opts).prepare(`${SELECT} WHERE id = ?`).get(id);
  return row && toRequest(row);
}

export function listRequests(filter: { day?: string; statuses?: readonly RequestStatus[] } = {}, opts: DbOption = {}): TwoRequest[] {
  return openTwoToday(opts).prepare(`${SELECT} WHERE (? IS NULL OR day = ?) ORDER BY day DESC, score DESC, id`).all(filter.day ?? null, filter.day ?? null)
    .map(toRequest).filter((request) => !filter.statuses || filter.statuses.includes(request.status));
}

export type NewRequest = Pick<TwoRequest, "day" | "purpose" | "personId" | "personWhy" | "variant" | "note"> & Partial<TwoRequest>;

export function insertRequest(input: NewRequest, opts: NowOption = {}): TwoRequest {
  const db = openTwoToday(opts);
  if (!getPerson(input.personId, { db })) throw new Error(`No person with id ${input.personId}`);
  const now = nowOf(opts);
  const row = { ...input, reasons: input.reasons ?? [], createdAt: now, updatedAt: now };
  const keys = (Object.keys(COLUMNS) as (keyof TwoRequest)[]).filter((key) => key !== "id" && row[key] !== undefined);
  const result = db.prepare(`INSERT INTO two_requests (${keys.map((key) => COLUMNS[key]).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
    .run(...keys.map((key) => (key === "reasons" ? JSON.stringify(row.reasons) : row[key] as string | number | null)));
  return getRequest(Number(result.lastInsertRowid), { db })!;
}

/** Changes a request only while it still has one of the `from` statuses. False when it moved on in the meantime. */
export function moveRequest(id: number, from: readonly RequestStatus[], set: Partial<Omit<TwoRequest, "id" | "reasons">>, opts: NowOption = {}): boolean {
  const entries = Object.entries({ ...set, updatedAt: nowOf(opts) }) as [keyof TwoRequest, string | number | null][];
  return Number(openTwoToday(opts).prepare(`UPDATE two_requests SET ${entries.map(([key]) => `${COLUMNS[key]} = ?`).join(", ")}
    WHERE id = ? AND status IN (${from.map(() => "?").join(", ")})`).run(...entries.map(([, value]) => value), id, ...from).changes) === 1;
}

export interface RunnerUp { eventId: number; score: number | null; whyNot: string }

export function saveRunnersUp(day: string, rows: RunnerUp[], opts: DbOption = {}): void {
  const db = openTwoToday(opts);
  withTransaction(db, () => {
    db.prepare("DELETE FROM two_runners_up WHERE day = ?").run(day);
    const insert = db.prepare("INSERT INTO two_runners_up (day, event_id, score, why_not) VALUES (?, ?, ?, ?)");
    for (const row of rows) insert.run(day, row.eventId, row.score, row.whyNot);
  });
}

export function listRunnersUp(day: string, opts: DbOption = {}): RunnerUp[] {
  return openTwoToday(opts).prepare("SELECT event_id AS eventId, score, why_not AS whyNot FROM two_runners_up WHERE day = ? ORDER BY score DESC, event_id").all(day) as unknown as RunnerUp[];
}

/** True for the first caller of a day, also across restarts. */
export function claimPickDay(day: string, opts: NowOption = {}): boolean {
  return Number(openTwoToday(opts).prepare("INSERT OR IGNORE INTO two_days (day, picked_at) VALUES (?, ?)").run(day, nowOf(opts)).changes) === 1;
}

export const pickedDay = (day: string, opts: DbOption = {}): boolean => openTwoToday(opts).prepare("SELECT 1 FROM two_days WHERE day = ?").get(day) !== undefined;

export interface Hold { id: number; personId: number; kind: HoldKind; holder: string; until: string | null; createdAt: string; /** 1 when the door handed them out. */ given: number }

/** Holds on any of these people that still count: not ended, and not past their date. */
export function activeHolds(personIds: number[], opts: NowOption = {}): Hold[] {
  if (personIds.length === 0) return [];
  return openTwoToday(opts).prepare(`SELECT id, person_id AS personId, kind, holder, until, created_at AS createdAt, given FROM two_holds
    WHERE person_id IN (${personIds.map(() => "?").join(", ")}) AND ended_at IS NULL AND (until IS NULL OR until > ?) ORDER BY id`)
    .all(...personIds, nowOf(opts)) as unknown as Hold[];
}

export function addHold(input: { personId: number; kind: HoldKind; holder: string; until?: string | null; given?: boolean }, opts: NowOption = {}): Hold {
  const db = openTwoToday(opts);
  if (!getPerson(input.personId, { db })) throw new Error(`No person with id ${input.personId}`);
  return withTransaction(db, () => {
    // One hold of each kind per holder; the newest date counts.
    db.prepare("UPDATE two_holds SET ended_at = ? WHERE person_id = ? AND kind = ? AND holder = ? AND ended_at IS NULL").run(nowOf(opts), input.personId, input.kind, input.holder);
    const id = Number(db.prepare("INSERT INTO two_holds (person_id, kind, holder, until, created_at, given) VALUES (?, ?, ?, ?, ?, ?)")
      .run(input.personId, input.kind, input.holder, input.until ?? null, nowOf(opts), input.given ? 1 : 0).lastInsertRowid);
    return { id, personId: input.personId, kind: input.kind, holder: input.holder, until: input.until ?? null, createdAt: nowOf(opts), given: input.given ? 1 : 0 };
  });
}

export function endHolds(personId: number, kind: HoldKind, holder: string, opts: NowOption = {}): boolean {
  return Number(openTwoToday(opts).prepare("UPDATE two_holds SET ended_at = ? WHERE person_id = ? AND kind = ? AND holder = ? AND ended_at IS NULL")
    .run(nowOf(opts), personId, kind, holder).changes) > 0;
}

export function countReservations(holder: string, opts: NowOption = {}): number {
  return Number(openTwoToday(opts).prepare("SELECT COUNT(*) AS n FROM two_holds WHERE holder = ? AND kind = 'reserved' AND ended_at IS NULL AND until > ?").get(holder, nowOf(opts))!.n);
}

/** Everybody a sender holds now, or everybody any sender holds. */
export const heldBy = (kind: HoldKind, holder?: string, opts: NowOption = {}): Hold[] =>
  openTwoToday(opts).prepare(`SELECT id, person_id AS personId, kind, holder, until, created_at AS createdAt, given FROM two_holds
    WHERE kind = ? AND (? IS NULL OR holder = ?) AND ended_at IS NULL AND (until IS NULL OR until > ?) ORDER BY id DESC`)
    .all(kind, holder ?? null, holder ?? null, nowOf(opts)) as unknown as Hold[];

/** Every hold this sender ever had, also those that ended. */
export const holdHistory = (holder: string, opts: DbOption = {}): Array<Pick<Hold, "personId" | "kind" | "createdAt" | "given">> =>
  openTwoToday(opts).prepare("SELECT person_id AS personId, kind, created_at AS createdAt, given FROM two_holds WHERE holder = ? ORDER BY id").all(holder) as unknown as Array<Pick<Hold, "personId" | "kind" | "createdAt" | "given">>;

export function setOutsideRequests(week: string, sender: string, requests: number, opts: DbOption = {}): void {
  const name = oneLine(sender).slice(0, 80);
  if (!name) throw new Error("Say who sent them.");
  if (!Number.isInteger(requests) || requests < 0 || requests > 1000) throw new Error("The number of requests must be a whole number from 0 to 1000.");
  openTwoToday(opts).prepare("INSERT INTO two_outside_requests (week, sender, requests) VALUES (?, ?, ?) ON CONFLICT (week, sender) DO UPDATE SET requests = excluded.requests").run(week, name, requests);
}

export function outsideRequests(week: string, opts: DbOption = {}): Array<{ sender: string; requests: number }> {
  return openTwoToday(opts).prepare("SELECT sender, requests FROM two_outside_requests WHERE week = ? ORDER BY sender").all(week) as unknown as Array<{ sender: string; requests: number }>;
}

/** Books a provider's paid actions before the call, so two calls at once never pass the day's limit together. */
export function reserveActions(input: { day: string; provider: string; tool: string; actions: number; limit: number }, opts: NowOption = {}): boolean {
  const db = openTwoToday(opts);
  return withTransaction(db, () => {
    if (actionsSpent(input.day, input.provider, { db }) + input.actions > input.limit) return false;
    db.prepare("INSERT INTO two_provider_actions (day, provider, tool, actions, at) VALUES (?, ?, ?, ?, ?)").run(input.day, input.provider, input.tool, input.actions, nowOf(opts));
    return true;
  });
}

export function actionsSpent(day: string, provider: string, opts: DbOption = {}): number {
  return Number(openTwoToday(opts).prepare("SELECT COALESCE(SUM(actions), 0) AS n FROM two_provider_actions WHERE day = ? AND provider = ?").get(day, provider)!.n);
}
