// In person events (#727): one local event from found to followed up.
//
//   found -> going -> went -> followed-up, or passed (with a reason)
//
// Events are networking_opportunities rows with kind 'event' or, for a career
// fair or employer hiring event (#461), 'career-fair' (networking.ts
// owns the tables and the matching that keeps one event one row). A stage
// change also writes the row's status, outcome and follow-up date, so the
// daily brief (application-due.ts), the weekly suggestions and the older MCP
// tools read the same thing the tab shows. Nothing here signs up, pays or
// sends anything.
import { randomUUID } from "node:crypto";
import { isValidTimeZone } from "../apply/zoned-time.js";
import { withTransaction } from "./db.js";
import { canonicalEventUrl } from "./event-match.js";
import type { DbOption } from "./gigs.js";
import {
  employerList, IN_PERSON_KIND_SQL, IN_PERSON_KINDS, networkingDb, NETWORKING_OUTCOMES, readEmployers,
  recordNetworkingOpportunity, recordStageChange, stageFromStatus,
  type EventDetails, type InPersonKind, type StageActor,
} from "./networking.js";
import { upsertPerson } from "./people.js";
import { foldText } from "./text-key.js";

export const IN_PERSON_STAGES = ["found", "going", "went", "followed-up", "passed"] as const;
export type InPersonStage = (typeof IN_PERSON_STAGES)[number];
type Outcome = (typeof NETWORKING_OUTCOMES)[number];

const DAY = 86_400_000;
/** A Went event's follow-up is due this long after the event unless the owner picks a date. */
export const DEFAULT_FOLLOW_UP_DAYS = 2;

export interface InPersonPerson {
  id: number;
  name: string;
  note: string | null;
  promised: string | null;
}

export interface StageChange {
  stage: string;
  at: string;
  by: string;
  note: string | null;
}

export interface InPersonEvent {
  id: number;
  sourceRef: string;
  /** "career-fair" for a career fair or employer hiring event, else "event". */
  kind: InPersonKind;
  /** Every other source ref matched to this event (mail, calendar, link). */
  aliases: string[];
  platform: string;
  title: string;
  /** UTC instant of the start; when `dateKnown` is false, only when the mail about it arrived. */
  startsAt: string;
  endsAt: string | null;
  timeZone: string | null;
  dateKnown: boolean;
  venue: string | null;
  address: string | null;
  organizer: string | null;
  cost: string | null;
  paid: boolean;
  signUpUrl: string | null;
  groupName: string | null;
  notes: string | null;
  fromCalendar: boolean;
  /** Where it is, when a source gave coordinates; the radius check uses them. */
  lat: number | null;
  lng: number | null;
  /** Employers attending (a career fair's exhibitors), as the sources and the owner listed them. */
  employers: string[];
  stage: InPersonStage;
  /** True when the row has no stage of its own yet (recorded before #727) and it was read from status/outcome. */
  stageDerived: boolean;
  passReason: string | null;
  outcome: Outcome | null;
  gigKey: string | null;
  followUpAt: string | null;
  people: InPersonPerson[];
  history: StageChange[];
  /** Why it is not listed under Coming up: an event needs a date and a place. Null when it is a listable event. */
  checkReason: string | null;
}

interface Row {
  id: number; sourceRef: string; kind: string; platform: string; title: string; date: string; url: string | null;
  status: string; outcome: Outcome | null; gigKey: string | null; followUpAt: string | null;
  stage: string | null; passReason: string | null; endsAt: string | null; timeZone: string | null;
  venue: string | null; address: string | null; organizer: string | null; cost: string | null; paid: number | null;
  groupName: string | null; notes: string | null; dateKnown: number | null; fromCalendar: number | null;
  lat: number | null; lng: number | null; employers: string | null;
}

const selectEvents = `SELECT id, source_ref AS sourceRef, kind, platform, title, date, url, status, outcome, gig_key AS gigKey,
  follow_up_at AS followUpAt, stage, pass_reason AS passReason, ends_at AS endsAt, time_zone AS timeZone, venue, address,
  organizer, cost, paid, group_name AS groupName, notes, date_known AS dateKnown, from_calendar AS fromCalendar,
  lat, lng, employers
  FROM networking_opportunities WHERE kind IN (${IN_PERSON_KIND_SQL})`;

/** The stage of a row recorded before #727, read from the status and outcome the older tools wrote. */
export const deriveStage: (row: { status: string; outcome: string | null }) => InPersonStage = stageFromStatus;

export function checkReason(row: { dateKnown: boolean; venue: string | null; address: string | null }): string | null {
  const place = !!(row.venue || row.address);
  if (!row.dateKnown && !place) return "No event date or place yet. It may be a newsletter.";
  if (!row.dateKnown) return "No event date yet, only when the message came.";
  if (!place) return "No place yet.";
  return null;
}

function toEvent(db: ReturnType<typeof networkingDb>, row: Row): InPersonEvent {
  const stage = (IN_PERSON_STAGES as readonly string[]).includes(row.stage ?? "") ? row.stage as InPersonStage : deriveStage(row);
  const dateKnown = row.dateKnown === 1;
  return {
    id: row.id, sourceRef: row.sourceRef, kind: row.kind === "career-fair" ? "career-fair" : "event", platform: row.platform, title: row.title,
    aliases: (db.prepare("SELECT source_ref FROM networking_aliases WHERE opportunity_id = ? ORDER BY at, source_ref").all(row.id) as { source_ref: string }[])
      .map((alias) => alias.source_ref),
    startsAt: row.date, endsAt: row.endsAt, timeZone: row.timeZone && isValidTimeZone(row.timeZone) ? row.timeZone : null, dateKnown,
    venue: row.venue, address: row.address, organizer: row.organizer, cost: row.cost, paid: row.paid === 1,
    signUpUrl: row.url, groupName: row.groupName, notes: row.notes, fromCalendar: row.fromCalendar === 1,
    lat: row.lat, lng: row.lng, employers: readEmployers(row.employers),
    stage, stageDerived: !row.stage, passReason: row.passReason, outcome: row.outcome, gigKey: row.gigKey,
    followUpAt: row.followUpAt,
    people: db.prepare(`SELECT p.id, p.name, n.note, n.promised FROM networking_people n JOIN people p ON p.id = n.person_id
      WHERE n.opportunity_id = ? ORDER BY p.name, p.id`).all(row.id) as unknown as InPersonPerson[],
    history: db.prepare(`SELECT stage, at, by, note FROM networking_stage_history WHERE opportunity_id = ? ORDER BY id`)
      .all(row.id) as unknown as StageChange[],
    checkReason: checkReason({ dateKnown, venue: row.venue, address: row.address }),
  };
}

export function listInPersonEvents(opts: DbOption = {}): InPersonEvent[] {
  const db = networkingDb(opts);
  return (db.prepare(`${selectEvents} ORDER BY date, id`).all() as unknown as Row[]).map((row) => toEvent(db, row));
}

export function getInPersonEvent(id: number, opts: DbOption = {}): InPersonEvent | undefined {
  const db = networkingDb(opts);
  const row = db.prepare(`${selectEvents} AND id = ?`).get(id) as unknown as Row | undefined;
  return row && toEvent(db, row);
}

function mustGet(db: ReturnType<typeof networkingDb>, id: number): Row {
  const row = db.prepare(`${selectEvents} AND id = ?`).get(id) as unknown as Row | undefined;
  if (!row) throw new Error(`No In person event with id ${id}.`);
  return row;
}

export interface AddEventInput extends EventDetails {
  title: string;
  /** UTC instant (with offset) of the start. */
  startsAt: string;
  url?: string | null;
  /** Stable id of where it came from. Default: the canonical link, or a new manual id. */
  sourceRef?: string;
  /** Platform id from list_accounts, or a site name. Default: the link's host, else "manual". */
  platform?: string;
  /** "career-fair" for a career fair or hiring event. Default "event"; a title that names a fair is stored as one. */
  kind?: InPersonKind;
}

/** Add an event by hand, from a link or from a source. The same event already known is filled in, never duplicated. */
export function addInPersonEvent(input: AddEventInput, opts: DbOption & { by?: StageActor } = {}): { event: InPersonEvent; merged: boolean } {
  const title = input.title.trim();
  if (!title) throw new Error("Give the event a title.");
  if (Number.isNaN(Date.parse(input.startsAt))) throw new Error("Give the event a start date and time.");
  // A source's zone it cannot name is dropped (the start is still an instant); a typed one is refused.
  if (opts.by !== "source" && input.timeZone?.trim() && !isValidTimeZone(input.timeZone.trim())) {
    throw new Error(`Unknown time zone: ${input.timeZone.trim().slice(0, 60)}.`);
  }
  const url = input.url?.trim() || null;
  const canonical = canonicalEventUrl(url);
  const { title: _title, startsAt, url: _url, sourceRef, platform, kind, ...event } = input;
  const recorded = recordNetworkingOpportunity({
    // A series shares one link across dates, so the start is part of a link's ref.
    sourceRef: sourceRef ?? (canonical ? `link:${canonical}|${new Date(startsAt).toISOString()}` : `manual:${randomUUID()}`),
    kind: kind === "career-fair" ? "career-fair" : "event",
    platform: platform ?? (canonical ? new URL(canonical).hostname : "manual"),
    title: title.slice(0, 250),
    date: startsAt,
    url: url ?? undefined,
    followUpAt: null,
    event,
    by: opts.by ?? "owner",
  }, opts);
  return { event: getInPersonEvent(recorded.id, opts)!, merged: !!recorded.merged };
}

export type EventEdit = Partial<Omit<AddEventInput, "sourceRef" | "platform">>;

/** The owner's edit of an event's details. Unlike a source match, this overwrites. */
export function updateInPersonEvent(id: number, edit: EventEdit, opts: DbOption = {}): InPersonEvent {
  const db = networkingDb(opts);
  withTransaction(db, () => {
    mustGet(db, id);
    const text = (value: string | null | undefined, max = 500) => value?.trim() ? value.trim().slice(0, max) : null;
    const sets: Record<string, string | number | null> = {};
    if (edit.title !== undefined) {
      if (!edit.title.trim()) throw new Error("Give the event a title.");
      sets.title = edit.title.trim().slice(0, 250);
    }
    if (edit.startsAt !== undefined) {
      if (Number.isNaN(Date.parse(edit.startsAt))) throw new Error("Give the event a start date and time.");
      sets.date = new Date(edit.startsAt).toISOString();
      sets.date_known = 1;
    }
    if (edit.endsAt !== undefined) sets.ends_at = edit.endsAt ? new Date(edit.endsAt).toISOString() : null;
    if (edit.url !== undefined) {
      const url = edit.url?.trim() ? new URL(edit.url.trim()) : null;
      if (url && (!["https:", "http:"].includes(url.protocol) || url.username || url.password)) {
        throw new Error("Enter an HTTP or HTTPS link without credentials.");
      }
      sets.url = url?.href ?? null;
    }
    for (const [key, column] of [["timeZone", "time_zone"], ["venue", "venue"], ["address", "address"], ["organizer", "organizer"],
      ["cost", "cost"], ["groupName", "group_name"]] as const) {
      if (edit[key] !== undefined) sets[column] = text(edit[key]);
    }
    if (sets.time_zone && !isValidTimeZone(String(sets.time_zone))) throw new Error(`Unknown time zone: ${String(sets.time_zone).slice(0, 60)}.`);
    if (edit.notes !== undefined) sets.notes = text(edit.notes, 4000);
    if (edit.paid !== undefined) sets.paid = edit.paid == null ? null : edit.paid ? 1 : 0;
    if (edit.dateKnown !== undefined) sets.date_known = edit.dateKnown ? 1 : 0;
    if (edit.fromCalendar !== undefined) sets.from_calendar = edit.fromCalendar ? 1 : null;
    if (edit.kind !== undefined) {
      if (!(IN_PERSON_KINDS as readonly string[]).includes(edit.kind)) throw new Error(`Unknown event kind "${String(edit.kind)}".`);
      sets.kind = edit.kind;
    }
    if (edit.employers !== undefined) sets.employers = employerList(edit.employers);
    if (edit.lat !== undefined || edit.lng !== undefined) {
      const lat = edit.lat ?? null;
      const lng = edit.lng ?? null;
      const valid = typeof lat === "number" && typeof lng === "number" && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
      if ((lat !== null || lng !== null) && !valid) throw new Error("Give both a latitude (-90 to 90) and a longitude (-180 to 180), or neither.");
      sets.lat = valid ? lat : null;
      sets.lng = valid ? lng : null;
    }
    const keys = Object.keys(sets);
    if (keys.length) {
      db.prepare(`UPDATE networking_opportunities SET ${keys.map((key) => `${key} = :${key}`).join(", ")} WHERE id = :id`)
        .run({ ...sets, id });
    }
  });
  return getInPersonEvent(id, opts)!;
}

export interface StageInput {
  /** Required for "passed": why the owner is not going. */
  reason?: string;
  /** For "went": when to follow up. Default two days after the event (or today, for an event logged late). */
  followUpAt?: string | null;
  /** For "followed-up": what came of it. */
  outcome?: Outcome;
  gigKey?: string | null;
  note?: string;
  by?: StageActor;
}

/** Move an event to a stage and record the change. Setting the stage it already has records nothing. */
export function setInPersonStage(id: number, stage: InPersonStage, input: StageInput = {}, opts: DbOption & { now?: number } = {}): InPersonEvent {
  if (!(IN_PERSON_STAGES as readonly string[]).includes(stage)) throw new Error(`Unknown stage "${stage}".`);
  const reason = input.reason?.trim() || null;
  if (stage === "passed" && !reason) throw new Error("Say why you are passing on this event.");
  const now = opts.now ?? Date.now();
  const db = networkingDb(opts);
  withTransaction(db, () => {
    const row = mustGet(db, id);
    const current = row.stage ?? deriveStage(row);
    const sameStage = row.stage === stage;
    let { status, outcome, followUpAt } = row;
    const gigKey = input.gigKey === undefined ? row.gigKey : input.gigKey;
    if (stage === "found" || stage === "going") {
      status = "open";
      if (current === "passed" || current === "followed-up") followUpAt = null;
    } else if (stage === "went") {
      status = "open";
      outcome = "met";
      const after = Math.max(Date.parse(row.endsAt ?? row.date), now - DAY);
      followUpAt = input.followUpAt === null ? null
        : input.followUpAt ? new Date(input.followUpAt).toISOString()
          : row.followUpAt ?? new Date(after + DEFAULT_FOLLOW_UP_DAYS * DAY).toISOString();
    } else if (stage === "followed-up") {
      status = "done";
      outcome = input.outcome ?? (outcome && outcome !== "met" ? outcome : "met");
      followUpAt = null;
    } else {
      status = "dismissed";
      followUpAt = null;
    }
    db.prepare(`UPDATE networking_opportunities SET stage = ?, pass_reason = ?, status = ?, outcome = ?, gig_key = ?, follow_up_at = ?
      WHERE id = ?`).run(stage, stage === "passed" ? reason!.slice(0, 500) : null, status, outcome, gigKey, followUpAt, id);
    if (!sameStage) recordStageChange(db, id, stage, input.by ?? "owner", (stage === "passed" ? reason : input.note?.trim() || null), new Date(now).toISOString());
  });
  return getInPersonEvent(id, opts)!;
}

export interface MetPerson {
  /** An existing person record; otherwise a name. */
  personId?: number;
  name?: string;
  email?: string;
  note?: string | null;
  promised?: string | null;
}

/**
 * Record who the owner met at an event: each becomes (or is matched to) a
 * people record and is linked with a note and what was promised. Marks the
 * event Went if it was not past that yet, and sets the follow-up date.
 */
export function recordPeopleMet(
  id: number,
  people: readonly MetPerson[],
  input: { followUpAt?: string | null; by?: StageActor } = {},
  opts: DbOption & { now?: number } = {},
): InPersonEvent {
  const db = networkingDb(opts);
  withTransaction(db, () => {
    const row = mustGet(db, id);
    const link = db.prepare(`INSERT INTO networking_people (opportunity_id, person_id, note, promised) VALUES (?, ?, ?, ?)
      ON CONFLICT (opportunity_id, person_id) DO UPDATE SET note = coalesce(excluded.note, note), promised = coalesce(excluded.promised, promised)`);
    for (const person of people) {
      const name = person.name?.trim();
      const email = person.email?.trim().toLowerCase();
      if (!person.personId && !name) throw new Error("Give each person a name.");
      const stored = upsertPerson({
        ...(person.personId ? { id: person.personId } : {}),
        ...(name ? { name } : {}),
        ...(email ? { handles: [{ channel: "email", handle: email }] } : {}),
      }, { db });
      link.run(id, stored.id, person.note?.trim() || null, person.promised?.trim() || null);
    }
    const stage = row.stage ?? deriveStage(row);
    if (stage === "found" || stage === "going") {
      setInPersonStage(id, "went", { followUpAt: input.followUpAt, by: input.by }, opts);
    } else if (input.followUpAt !== undefined) {
      db.prepare("UPDATE networking_opportunities SET follow_up_at = ? WHERE id = ?")
        .run(input.followUpAt ? new Date(input.followUpAt).toISOString() : null, id);
    }
  });
  return getInPersonEvent(id, opts)!;
}

/** Remove a person from an event (the people record itself stays). */
export function removePersonFromEvent(id: number, personId: number, opts: DbOption = {}): InPersonEvent {
  const db = networkingDb(opts);
  mustGet(db, id);
  db.prepare("DELETE FROM networking_people WHERE opportunity_id = ? AND person_id = ?").run(id, personId);
  return getInPersonEvent(id, opts)!;
}

// Groups the owner belongs to.

export interface NetworkingGroup {
  id: number;
  name: string;
  url: string | null;
  schedule: string | null;
  notes: string | null;
  lastAttended: { id: number; title: string; startsAt: string } | null;
  next: { id: number; title: string; startsAt: string } | null;
}

const groupKey = (name: string) => foldText(name).replace(/\s+/g, " ").trim();

export function saveNetworkingGroup(
  input: { id?: number; name: string; url?: string | null; schedule?: string | null; notes?: string | null },
  opts: DbOption = {},
): NetworkingGroup {
  const name = input.name.trim().slice(0, 200);
  if (!name) throw new Error("Give the group a name.");
  const url = input.url?.trim() ? new URL(input.url.trim()) : null;
  if (url && (!["https:", "http:"].includes(url.protocol) || url.username || url.password)) {
    throw new Error("Enter an HTTP or HTTPS link without credentials.");
  }
  const db = networkingDb(opts);
  const values = [name, groupKey(name), url?.href ?? null, input.schedule?.trim().slice(0, 300) || null, input.notes?.trim().slice(0, 2000) || null];
  const id = withTransaction(db, () => {
    if (input.id) {
      const changed = db.prepare("UPDATE networking_groups SET name = ?, name_key = ?, url = ?, schedule = ?, notes = ? WHERE id = ?")
        .run(...values, input.id);
      if (!changed.changes) throw new Error(`No group with id ${input.id}.`);
      return input.id;
    }
    db.prepare(`INSERT INTO networking_groups (name, name_key, url, schedule, notes) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (name_key) DO UPDATE SET name = excluded.name, url = coalesce(excluded.url, url),
      schedule = coalesce(excluded.schedule, schedule), notes = coalesce(excluded.notes, notes)`).run(...values);
    return (db.prepare("SELECT id FROM networking_groups WHERE name_key = ?").get(groupKey(name)) as { id: number }).id;
  });
  return listNetworkingGroups(opts).find((group) => group.id === id)!;
}

export function deleteNetworkingGroup(id: number, opts: DbOption = {}): boolean {
  return networkingDb(opts).prepare("DELETE FROM networking_groups WHERE id = ?").run(id).changes > 0;
}

export function listNetworkingGroups(opts: DbOption & { now?: number } = {}): NetworkingGroup[] {
  const db = networkingDb(opts);
  const now = opts.now ?? Date.now();
  const groups = db.prepare("SELECT id, name, url, schedule, notes FROM networking_groups ORDER BY name, id").all() as unknown as
    Array<Omit<NetworkingGroup, "lastAttended" | "next">>;
  const events = listInPersonEvents(opts).filter((event) => event.groupName);
  return groups.map((group) => {
    const mine = events.filter((event) => groupKey(event.groupName!) === groupKey(group.name));
    const attended = mine.filter((event) => event.stage === "went" || event.stage === "followed-up").at(-1);
    const next = mine.find((event) => event.dateKnown && Date.parse(event.startsAt) >= now && event.stage !== "passed");
    const brief = (event: InPersonEvent | undefined) => event ? { id: event.id, title: event.title, startsAt: event.startsAt } : null;
    return { ...group, lastAttended: brief(attended), next: brief(next) };
  });
}

// Results.

export interface InPersonResults {
  attended: number;
  peopleMet: number;
  followUpsDone: number;
  followUpsDue: number;
  passed: number;
  /** Events that led to a lead (a call or client) or an application. */
  leads: Array<{ id: number; title: string; outcome: Outcome; gigKey: string | null }>;
}

export function inPersonResults(opts: DbOption & { now?: number; since?: string } = {}): InPersonResults {
  const now = opts.now ?? Date.now();
  const events = listInPersonEvents(opts).filter((event) => !opts.since || event.startsAt >= opts.since);
  const attended = events.filter((event) => event.stage === "went" || event.stage === "followed-up");
  return {
    attended: attended.length,
    peopleMet: new Set(attended.flatMap((event) => event.people.map((person) => person.id))).size,
    followUpsDone: events.filter((event) => event.stage === "followed-up").length,
    followUpsDue: events.filter((event) => event.stage === "went" && event.followUpAt && Date.parse(event.followUpAt) <= now).length,
    passed: events.filter((event) => event.stage === "passed").length,
    leads: events.flatMap((event) => event.outcome === "lead" || event.outcome === "application"
      ? [{ id: event.id, title: event.title, outcome: event.outcome, gigKey: event.gigKey }] : []),
  };
}
