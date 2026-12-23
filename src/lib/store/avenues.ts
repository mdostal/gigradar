import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export const kinds = [
  "adjunct",
  "guest lecture",
  "continuing education",
  "corporate training",
  "executive training",
  "grant",
  "meetup",
  "workshop",
  "attendee",
  "speaker",
  "sponsor",
  "channel",
  "networking",
  "board",
  "creator deal",
] as const;
export const stages = [
  "planned",
  "contacted",
  "applied",
  "confirmed",
  "declined",
  "attended",
  "done",
  "cancelled",
] as const;
/** Stages with nothing left to do. */
export const closedStages: readonly string[] = ["done", "cancelled", "declined"];
export const isEvent = (kind: string) => kind === "meetup" || kind === "workshop";
const short = z.string().trim().max(300);
const fields = z.object({
  kind: z.enum(kinds),
  title: short.min(1),
  stage: z.enum(stages).default("planned"),
  date: z.iso.date().optional().describe("Local event date or application deadline"),
  time: z.iso.time({ precision: -1 }).optional(),
  venue: short.optional(),
  contact: short.optional(),
  channel: short.optional(),
  notes: z.string().max(4000).optional(),
  followUp: z.iso.date().optional(),
  eventId: z.uuid().optional(),
});
export const saveInput = fields
  .extend({
    id: z.uuid().optional(),
    revision: z.number().int().positive().optional(),
    months: z.number().int().min(1).max(24).default(1),
  })
  .strict();
type Entry = z.output<typeof fields> & { id: string; revision: number };

function monthly(date: string, offset: number) {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + offset + 1, 0);
  d.setUTCDate(Math.min(day, d.getUTCDate()));
  return z.iso.date().parse(d.toISOString().slice(0, 10));
}

export function listAvenues(opts: DbOption = {}): Entry[] {
  return (opts.db ?? getDb())
    .prepare("SELECT id, revision, item FROM avenues ORDER BY json_extract(item,'$.date') NULLS LAST, rowid")
    .all()
    .map((row) => ({
      ...fields.parse(JSON.parse(String(row.item))),
      id: String(row.id),
      revision: Number(row.revision),
    }));
}

export function saveAvenue(input: z.input<typeof saveInput>): Entry[] {
  const { id, revision, months, ...item } = saveInput.parse(input);
  const event = isEvent(item.kind);
  if (!!id !== !!revision) throw Error("Updates require both id and revision");
  if (months > 1 && (id || !event)) throw Error("Repeat only new events");
  if (event && (!item.date || item.eventId))
    throw Error("Events need a date and cannot belong to another event");
  if (item.time && !item.date) throw Error("Choose a date with the time");
  if (item.kind === "attendee" && !item.eventId) throw Error("Choose an event for the RSVP");

  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const kindOf = (key: string) =>
      String(db.prepare("SELECT json_extract(item,'$.kind') AS kind FROM avenues WHERE id=?").get(key)?.kind);
    if (item.eventId && !isEvent(kindOf(item.eventId))) throw Error("Unknown event");
    if (id && kindOf(id) !== item.kind) throw Error("Entry missing or kind changed");
    const saved: Entry[] = [];
    for (let i = 0; i < months; i++) {
      const data =
        i && item.date
          ? { ...item, date: monthly(item.date, i), followUp: item.followUp && monthly(item.followUp, i) }
          : item;
      const key = id ?? randomUUID();
      const json = JSON.stringify(data);
      if (id && revision) {
        const result = db
          .prepare("UPDATE avenues SET item=?, revision=revision+1 WHERE id=? AND revision=?")
          .run(json, id, revision);
        if (!result.changes) throw Error("Stale revision. Reload before editing.");
      } else {
        db.prepare("INSERT INTO avenues (id, revision, item) VALUES (?,1,?)").run(key, json);
      }
      saved.push({ ...data, id: key, revision: (revision ?? 0) + 1 });
    }
    db.exec("COMMIT");
    return saved;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// A starter file can add leads, never overwrite a record or create an RSVP.
const starter = fields
  .omit({ eventId: true })
  .extend({
    kind: z.enum([
      "adjunct",
      "guest lecture",
      "continuing education",
      "corporate training",
      "executive training",
      "grant",
      "channel",
      "networking",
      "board",
      "creator deal",
    ]),
  })
  .strict();

export function importAvenues(input: unknown) {
  const rows = z.array(starter).min(1).max(200).parse(input);
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const insert = db.prepare(
      "INSERT INTO avenues (starter_key, id, revision, item) VALUES (?,?,1,?) ON CONFLICT(starter_key) DO NOTHING",
    );
    for (const row of rows) {
      // A stable key keeps subsequent imports from undoing local edits.
      insert.run(JSON.stringify([row.kind, row.title]), randomUUID(), JSON.stringify(row));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
