import { z } from "zod";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
// check_submit rolls back its savepoint. Creating the optional people schema
// there would leave its connection-level readiness cache out of sync.
function hasPeople(db: NonNullable<DbOption["db"]>) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='interactions'").get();
}

const label = z.string().trim().min(1);
const tags = z.array(label).default([]);
const schema = z.object({
  id: label, occurredAt: z.iso.datetime({ offset: true }), channel: label, type: label,
  claimedOrg: label.optional(), claimedPerson: label.optional(),
  personId: z.number().int().positive().optional(), companyId: z.number().int().positive().optional(),
  gigKey: label.optional(), lure: z.string().default(""), asks: tags, redFlags: tags,
  exposed: tags, actions: tags, verdict: label,
}).strict();
export type Incident = z.infer<typeof schema>;
const withdrawal = z.object({
  reason: z.literal("scam"), details: label, exposed: tags,
});

// Project existing marks instead of copying them on each write. This also
// includes older marks and respects deletion of an erroneous people fact.
export function incidents(opts: DbOption = {}): Incident[] {
  const db = opts.db ?? getDb();
  const rows = new Map<string, Incident>();
  for (const { payload } of db.prepare("SELECT payload FROM private_incidents").all()) {
    const record: Incident = JSON.parse(String(payload));
    rows.set(record.id, record);
  }
  function mark(id: string, fields: Partial<Incident> & Pick<Incident, "occurredAt" | "channel">) {
    const prior = rows.get(id);
    rows.set(id, {
      type: "unspecified", lure: "", asks: [], redFlags: [], actions: [], exposed: [],
      ...prior, ...fields, id, verdict: "scam",
    });
  }
  const facts = hasPeople(db) ? db.prepare(`
    SELECT i.person_id, coalesce(i.company_id,p.company_id) AS company_id,
      i.gig_key, i.occurred_at, i.source, p.name, c.name AS org
    FROM interactions i LEFT JOIN people p ON p.id=i.person_id
    LEFT JOIN companies c ON c.id=coalesce(i.company_id,p.company_id)
    WHERE i.kind='fact' AND lower(trim(i.summary))='scam'
    ORDER BY i.id`).all() : [];
  for (const r of facts) {
    if (!r.person_id && !r.company_id && !r.gig_key) continue;
    const id = r.gig_key ? "gig:"+r.gig_key : r.person_id ? "person:"+r.person_id : "company:"+r.company_id;
    mark(id, {
      occurredAt: String(r.occurred_at), channel: String(r.source),
      ...(r.person_id ? { personId: Number(r.person_id), claimedPerson: String(r.name) } : {}),
      ...(r.company_id ? { companyId: Number(r.company_id), claimedOrg: String(r.org) } : {}),
      ...(r.gig_key ? { gigKey: String(r.gig_key) } : {}),
    });
  }
  for (const r of db.prepare(`
    SELECT h.gig_key, h.at, h.evidence, a.channel, g.company
    FROM application_stage_history h JOIN applications a ON a.gig_key=h.gig_key
    LEFT JOIN gigs g ON g.key=h.gig_key
    WHERE h.event='withdrawn as scam' AND h.learned_from='manual' AND json_valid(h.evidence)
    ORDER BY h.id`).all()) {
    const evidence = withdrawal.safeParse(JSON.parse(String(r.evidence))).data;
    if (!evidence) continue;
    const id = "gig:"+r.gig_key;
    const prior = rows.get(id);
    mark(id, {
      gigKey: String(r.gig_key), occurredAt: String(r.at), channel: String(r.channel),
      ...(r.company ? { claimedOrg: String(r.company) } : {}),
      redFlags: [...new Set([...(prior?.redFlags ?? []), evidence.details])],
      exposed: [...new Set([...(prior?.exposed ?? []), ...evidence.exposed])],
      actions: [...new Set([...(prior?.actions ?? []), "withdrawn"])],
    });
  }
  return [...rows.values()].sort((a,b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
}

export function importIncidents(jsonl: string, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const save = db.prepare("INSERT INTO private_incidents VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload");
    let count = 0;
    for (const [index, line] of jsonl.split("\n").entries()) {
      if (!line.trim()) continue;
      let row: Incident;
      try {
        row = schema.parse(JSON.parse(line));
      } catch {
        throw new Error(`Invalid incident at line ${index+1}`);
      }
      save.run(row.id, JSON.stringify(row));
      count++;
    }
    return count;
  });
}

export function incidentCounts(rows: Incident[]) {
  const type = new Map<string, number>();
  const channel = new Map<string, number>();
  const week = new Map<string, number>();
  const exposure = new Map([["phone", 0], ["resume", 0]]);
  function add(group: Map<string, number>, key: string) {
    group.set(key, (group.get(key) ?? 0) + 1);
  }
  for (const row of rows) {
    add(type, row.type);
    add(channel, row.channel);
    const date = new Date(row.occurredAt);
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay()+6)%7);
    add(week, date.toISOString().slice(0,10));
    if (row.verdict !== "scam") continue;
    const fields = new Set(row.exposed.map(s => s.trim().toLowerCase().replaceAll("é","e")));
    for (const key of exposure.keys()) if (fields.has(key)) add(exposure, key);
  }
  return { type, channel, week, exposure };
}

// Expand links only for prevention. A company with multiple contacts or
// applications still counts as one incident in the dashboard.
export function incidentMarks(opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  const marks = incidents({ db }).filter(row => row.verdict === "scam");
  if (!marks.length) return [];
  if (!hasPeople(db)) {
    const gig = db.prepare("SELECT company FROM gigs WHERE key=?");
    return marks.map(row => ({
      person: row.claimedPerson ?? null, gigKey: row.gigKey ?? null,
      company: row.claimedOrg ?? (row.gigKey ? gig.get(row.gigKey)?.company as string | null : null) ?? null,
      domain: null, handle: null,
    }));
  }
  // Include the explicit gig even if this contact also has other applications.
  const links = marks.flatMap(({ personId, companyId, claimedOrg, claimedPerson, gigKey }) => {
    const contact = { personId, companyId, claimedOrg, claimedPerson };
    return personId && gigKey ? [contact, { gigKey }] : [{ ...contact, gigKey }];
  });
  return db.prepare(`
    SELECT DISTINCT coalesce(p.name,m.value->>'claimedPerson') AS person,
      coalesce(c.name,m.value->>'claimedOrg',g.company) AS company,
      c.domain, h.handle, coalesce(a.gig_key,m.value->>'gigKey') AS gigKey
    FROM json_each(?) m
    LEFT JOIN gigs g ON g.key=m.value->>'gigKey'
    LEFT JOIN people p ON p.id=m.value->>'personId'
    LEFT JOIN companies c ON c.id=coalesce(m.value->>'companyId',p.company_id)
    LEFT JOIN people contacts ON contacts.company_id=c.id OR contacts.id=p.id
    LEFT JOIN person_handles h ON h.person_id=contacts.id
    LEFT JOIN person_applications a ON a.person_id=p.id
  `).all(JSON.stringify(links)) as {
    person: string|null; company: string|null; domain: string|null; handle: string|null; gigKey: string|null;
  }[];
}
