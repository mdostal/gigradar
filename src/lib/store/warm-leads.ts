// Warm leads (#391): a person the owner could reach out to about one gig,
// with where the outreach stands. One row per (person, gig key).
//
// Approval guardrail. gigradar never sends a message or a connection request
// for a warm lead: there is no send path here at all. The owner (or an agent
// acting by its own means) sends it, and this store only records that it was
// sent, and refuses to unless the owner approved that exact message first.
// Changing the plan of an approved lead withdraws the approval.
//
// Like networking.ts, this module creates its own tables on first use. A
// sent outreach becomes a networking opportunity (so its follow-up shows in
// listNetworkingFollowUps() and the application-due list) and an
// outbound-message interaction on the person's timeline.
import type { DatabaseSync } from "node:sqlite";

import { listApplications } from "./applications.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { recordNetworkingOpportunity, updateNetworkingOpportunity } from "./networking.js";
import { ensurePeopleSchema, getPerson, getRelationshipContext, recordInteraction, type RelationshipContext } from "./people.js";

export const WARM_LEAD_STATUSES = ["needs-context", "ready", "approved", "sent", "replied", "no-reply", "declined", "referred", "dismissed"] as const;
export type WarmLeadStatus = (typeof WARM_LEAD_STATUSES)[number];

export const WARM_OUTREACH_APPROACHES = ["referral-ask", "recruiter-ping", "soft-reconnect", "second-degree-connect"] as const;
export type WarmOutreachApproach = (typeof WARM_OUTREACH_APPROACHES)[number];

export const WARM_LEAD_OUTCOMES = ["replied", "no-reply", "declined", "referred"] as const;
export type WarmLeadOutcome = (typeof WARM_LEAD_OUTCOMES)[number];

/** Days after sending when a follow-up is due, unless the caller says otherwise. */
export const WARM_LEAD_FOLLOW_UP_DAYS = 5;
const DAY = 86_400_000;

export interface WarmLead {
  id: number;
  personId: number;
  personName: string;
  personRole: string | null;
  company: string | null;
  gigKey: string;
  /** How this person is tied to the gig: "recruiter", "hiring-manager", "connection", ... */
  relation: string;
  /** For a 2nd-degree lead, the 1st-degree connection who knows them, when known. */
  viaPersonId: number | null;
  status: WarmLeadStatus;
  approach: WarmOutreachApproach | null;
  desiredOutcome: string | null;
  channel: string | null;
  /** The message exactly as the owner approved it. */
  approvedMessage: string | null;
  approvedAt: string | null;
  sentAt: string | null;
  networkingOpportunityId: number | null;
  source: string;
  relationship: RelationshipContext;
  createdAt: string;
  updatedAt: string;
}

interface WarmLeadRow {
  id: number;
  person_id: number;
  gig_key: string;
  relation: string;
  via_person_id: number | null;
  status: string;
  approach: string | null;
  desired_outcome: string | null;
  channel: string | null;
  approved_message: string | null;
  approved_at: string | null;
  sent_at: string | null;
  networking_opportunity_id: number | null;
  source: string;
  created_at: string;
  updated_at: string;
}

const initialized = new WeakSet<DatabaseSync>();

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  if (initialized.has(db)) return db;
  ensurePeopleSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS warm_leads (
      id                        INTEGER PRIMARY KEY AUTOINCREMENT,
      person_id                 INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      gig_key                   TEXT NOT NULL,   -- not a foreign key, as in person_applications
      relation                  TEXT NOT NULL,
      via_person_id             INTEGER REFERENCES people(id) ON DELETE SET NULL,
      status                    TEXT NOT NULL CHECK (status IN (${WARM_LEAD_STATUSES.map((s) => `'${s}'`).join(", ")})),
      approach                  TEXT CHECK (approach IS NULL OR approach IN (${WARM_OUTREACH_APPROACHES.map((s) => `'${s}'`).join(", ")})),
      desired_outcome           TEXT,
      channel                   TEXT,
      approved_message          TEXT,
      approved_at               TEXT,
      sent_at                   TEXT,
      networking_opportunity_id INTEGER,
      source                    TEXT NOT NULL,
      created_at                TEXT NOT NULL,
      updated_at                TEXT NOT NULL,
      UNIQUE (person_id, gig_key)
    );
    CREATE INDEX IF NOT EXISTS idx_warm_leads_gig ON warm_leads(gig_key);
  `);
  initialized.add(db);
  return db;
}

/** The owner has said how they know the person: enough to calibrate an outreach. */
export function hasRelationshipContext(relationship: RelationshipContext): boolean {
  return relationship.warmthTier !== null && relationship.howKnown !== null;
}

function toLead(db: DatabaseSync, row: WarmLeadRow): WarmLead {
  const person = getPerson(row.person_id, { db });
  return {
    id: row.id,
    personId: row.person_id,
    personName: person?.name ?? "",
    personRole: person?.role ?? null,
    company: person?.company?.name ?? null,
    gigKey: row.gig_key,
    relation: row.relation,
    viaPersonId: row.via_person_id,
    status: row.status as WarmLeadStatus,
    approach: row.approach as WarmOutreachApproach | null,
    desiredOutcome: row.desired_outcome,
    channel: row.channel,
    approvedMessage: row.approved_message,
    approvedAt: row.approved_at,
    sentAt: row.sent_at,
    networkingOpportunityId: row.networking_opportunity_id,
    source: row.source,
    relationship: getRelationshipContext(row.person_id, { db }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function row(db: DatabaseSync, id: number): WarmLeadRow {
  const found = db.prepare("SELECT * FROM warm_leads WHERE id = ?").get(id) as unknown as WarmLeadRow | undefined;
  if (!found) throw new Error(`warm leads: no warm lead with id ${id}`);
  return found;
}

/** Statuses a lead can still move out of by itself: context arriving makes it ready, context removed sends it back. */
function refreshedStatus(db: DatabaseSync, current: WarmLeadRow): WarmLeadStatus {
  if (current.status !== "needs-context" && current.status !== "ready") return current.status as WarmLeadStatus;
  return hasRelationshipContext(getRelationshipContext(current.person_id, { db })) ? "ready" : "needs-context";
}

export function getWarmLead(id: number, opts: DbOption = {}): WarmLead | undefined {
  const db = open(opts);
  const found = db.prepare("SELECT * FROM warm_leads WHERE id = ?").get(id) as unknown as WarmLeadRow | undefined;
  if (!found) return undefined;
  const status = refreshedStatus(db, found);
  return toLead(db, { ...found, status });
}

export interface WarmLeadFilter {
  gigKey?: string;
  personId?: number;
  statuses?: WarmLeadStatus[];
}

export function listWarmLeads(filter: WarmLeadFilter = {}, opts: DbOption = {}): WarmLead[] {
  const db = open(opts);
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (filter.gigKey !== undefined) {
    where.push("gig_key = ?");
    args.push(filter.gigKey);
  }
  if (filter.personId !== undefined) {
    where.push("person_id = ?");
    args.push(filter.personId);
  }
  const rows = db.prepare(`SELECT * FROM warm_leads ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`).all(...args) as unknown as WarmLeadRow[];
  const leads = rows.map((r) => toLead(db, { ...r, status: refreshedStatus(db, r) }));
  return filter.statuses?.length ? leads.filter((lead) => filter.statuses!.includes(lead.status)) : leads;
}

export interface WarmLeadInput {
  personId: number;
  gigKey: string;
  relation: string;
  viaPersonId?: number;
  /** What found it: "detect", "owner", "linkedin", ... */
  source: string;
}

/** Saves a warm lead, or returns the one already there for this person and gig (its status and plan are kept). */
export function upsertWarmLead(input: WarmLeadInput, opts: DbOption & { now?: string } = {}): WarmLead & { created: boolean } {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    if (!getPerson(input.personId, { db })) throw new Error(`warm leads: no person with id ${input.personId}`);
    const status: WarmLeadStatus = hasRelationshipContext(getRelationshipContext(input.personId, { db })) ? "ready" : "needs-context";
    const inserted = db.prepare(
      `INSERT INTO warm_leads (person_id, gig_key, relation, via_person_id, status, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(person_id, gig_key) DO NOTHING`,
    ).run(input.personId, input.gigKey, input.relation.trim() || "contact", input.viaPersonId ?? null, status, input.source.trim() || "owner", now, now);
    const found = db.prepare("SELECT * FROM warm_leads WHERE person_id = ? AND gig_key = ?").get(input.personId, input.gigKey) as unknown as WarmLeadRow;
    if (!inserted.changes && input.viaPersonId !== undefined && found.via_person_id === null) {
      db.prepare("UPDATE warm_leads SET via_person_id = ?, updated_at = ? WHERE id = ?").run(input.viaPersonId, now, found.id);
      found.via_person_id = input.viaPersonId;
    }
    return { ...toLead(db, { ...found, status: refreshedStatus(db, found) }), created: inserted.changes > 0 };
  });
}

export interface WarmLeadPlanInput {
  approach?: WarmOutreachApproach | null;
  desiredOutcome?: string | null;
  channel?: string | null;
  /** "dismissed" to drop the lead; "ready" to reopen a dismissed one. */
  status?: "dismissed" | "ready";
}

/**
 * Changes what the outreach should aim for. On an approved lead this
 * withdraws the approval: the owner approves the message again before it
 * can be recorded as sent. A sent lead's plan can no longer change.
 */
export function updateWarmLeadPlan(id: number, input: WarmLeadPlanInput, opts: DbOption & { now?: string } = {}): WarmLead {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const current = row(db, id);
    const done = !["needs-context", "ready", "approved", "dismissed"].includes(current.status);
    if (done) throw new Error(`warm leads: lead ${id} was already sent (${current.status}); record its outcome instead`);
    const text = (given: string | null | undefined, stored: string | null): string | null => given === undefined ? stored : given?.trim() || null;
    const approach = input.approach === undefined ? current.approach : input.approach;
    const desired = text(input.desiredOutcome, current.desired_outcome);
    const channel = text(input.channel, current.channel);
    const planChanged = approach !== current.approach || desired !== current.desired_outcome || channel !== current.channel;
    let status = current.status;
    if (input.status === "dismissed") status = "dismissed";
    else if (input.status === "ready" || (status === "approved" && planChanged)) status = "ready";
    const withdraw = current.status === "approved" && status !== "approved";
    db.prepare(
      `UPDATE warm_leads SET approach = ?, desired_outcome = ?, channel = ?, status = ?,
         approved_message = ?, approved_at = ?, updated_at = ? WHERE id = ?`,
    ).run(approach, desired, channel, status, withdraw ? null : current.approved_message, withdraw ? null : current.approved_at, now, id);
    const next = row(db, id);
    return toLead(db, { ...next, status: refreshedStatus(db, next) });
  });
}

export interface WarmOutreachApproval {
  /** The message exactly as the owner approved it. */
  message: string;
  approach: WarmOutreachApproach;
  /** How it will go out: "linkedin-message", "linkedin-connect", "email", ... */
  channel: string;
  /** Must be true: the owner read this message and approved it. */
  ownerApproved: boolean;
}

/** Records the owner's approval of one exact message. Needs the owner's relationship context first. */
export function approveWarmOutreach(id: number, approval: WarmOutreachApproval, opts: DbOption & { now?: string } = {}): WarmLead {
  if (approval.ownerApproved !== true) throw new Error("warm leads: only the owner can approve an outreach; ask them first");
  const message = approval.message.trim();
  const channel = approval.channel.trim();
  if (!message) throw new Error("warm leads: an approval needs the message being approved");
  if (!channel) throw new Error("warm leads: an approval needs the channel it will go out on");
  if (!WARM_OUTREACH_APPROACHES.includes(approval.approach)) throw new Error(`warm leads: "${approval.approach}" is not an approach`);
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const current = row(db, id);
    const status = refreshedStatus(db, current);
    if (status === "needs-context") throw new Error(`warm leads: ask the owner how they know this person before approving an outreach to them (lead ${id})`);
    if (status !== "ready" && status !== "approved") throw new Error(`warm leads: lead ${id} is ${status}; only an unsent lead can be approved`);
    db.prepare(
      `UPDATE warm_leads SET status = 'approved', approach = ?, channel = ?, approved_message = ?, approved_at = ?, updated_at = ? WHERE id = ?`,
    ).run(approval.approach, channel, message, now, now, id);
    return toLead(db, row(db, id));
  });
}

export interface WarmOutreachSent {
  /** When it was sent. Default: now. */
  sentAt?: string;
  /** Days until a follow-up is due; null for none. Default WARM_LEAD_FOLLOW_UP_DAYS. */
  followUpDays?: number | null;
  /** The message as sent; must match the approved message when given. */
  message?: string;
}

/**
 * Records that the owner sent the approved outreach. Refuses unless the
 * owner approved it, and refuses a message that differs from the approved
 * one. Adds an outbound-message interaction to the person's timeline and a
 * networking opportunity with the follow-up date. Idempotent.
 */
export function recordWarmOutreachSent(id: number, sent: WarmOutreachSent = {}, opts: DbOption & { now?: string } = {}): WarmLead {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const current = row(db, id);
    if (current.status !== "approved") {
      if (current.sent_at) return toLead(db, current);
      throw new Error(`warm leads: lead ${id} has no owner approval; nothing may be sent to this person until the owner approves the exact message`);
    }
    if (sent.message !== undefined && sent.message.trim() !== current.approved_message) {
      throw new Error(`warm leads: that message differs from the one the owner approved for lead ${id}; get the new text approved first`);
    }
    const sentAt = new Date(sent.sentAt ?? now).toISOString();
    if (Number.isNaN(Date.parse(sentAt))) throw new Error(`warm leads: "${sent.sentAt}" is not a date`);
    const person = getPerson(current.person_id, { db })!;
    const days = sent.followUpDays === undefined ? WARM_LEAD_FOLLOW_UP_DAYS : sent.followUpDays;
    const opportunity = recordNetworkingOpportunity({
      sourceRef: `warm-lead:${id}`,
      kind: "intro",
      platform: current.channel ?? "owner",
      title: `${current.approach ?? "Warm outreach"} to ${person.name} about ${current.gig_key}`,
      date: sentAt,
      people: [{ id: person.id }],
      followUpAt: days === null ? null : new Date(Date.parse(sentAt) + days * DAY).toISOString(),
    }, { db });
    // networking_opportunities.gig_key references the applications ledger.
    if (listApplications({ db }).some((application) => application.gigKey === current.gig_key)) {
      updateNetworkingOpportunity(opportunity.id, { gigKey: current.gig_key }, { db });
    }
    // Attached to the person and the gig, not the company: an outreach to a
    // contact is not a message to the employer, so company rollups ignore it.
    recordInteraction({
      personId: person.id,
      gigKey: current.gig_key,
      kind: "outbound-message",
      occurredAt: sentAt,
      summary: `Sent an owner-approved ${current.approach ?? "warm outreach"} over ${current.channel ?? "an unrecorded channel"}.`,
      source: "owner",
      externalRef: `warm-lead:${id}:sent`,
    }, { db, now });
    db.prepare("UPDATE warm_leads SET status = 'sent', sent_at = ?, networking_opportunity_id = ?, updated_at = ? WHERE id = ?")
      .run(sentAt, opportunity.id, now, id);
    return toLead(db, row(db, id));
  });
}

const NETWORKING_OUTCOME: Record<WarmLeadOutcome, "met" | "no-reply" | "lead"> = {
  replied: "met",
  "no-reply": "no-reply",
  declined: "met",
  referred: "lead",
};

/** Records what came of a sent outreach, on the lead, its networking follow-up and the person's timeline. */
export function recordWarmLeadOutcome(id: number, outcome: WarmLeadOutcome, input: { summary?: string; at?: string } = {}, opts: DbOption & { now?: string } = {}): WarmLead {
  if (!WARM_LEAD_OUTCOMES.includes(outcome)) throw new Error(`warm leads: "${outcome}" is not an outcome`);
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const current = row(db, id);
    if (!current.sent_at) throw new Error(`warm leads: lead ${id} was not sent yet`);
    if (current.networking_opportunity_id !== null) {
      updateNetworkingOpportunity(current.networking_opportunity_id, { outcome: NETWORKING_OUTCOME[outcome] }, { db });
    }
    if (outcome !== "no-reply") {
      const person = getPerson(current.person_id, { db })!;
      // Person only: a contact's reply is not the employer answering the
      // application, so it must not count as "replied" in company rollups.
      recordInteraction({
        personId: current.person_id,
        kind: "inbound-message",
        occurredAt: input.at ?? now,
        summary: input.summary?.trim() || `Replied to the warm outreach about ${current.gig_key}: ${outcome}.`,
        source: "owner",
        externalRef: `warm-lead:${id}:${outcome}`,
      }, { db, now });
    }
    db.prepare("UPDATE warm_leads SET status = ?, updated_at = ? WHERE id = ?").run(outcome, now, id);
    return toLead(db, row(db, id));
  });
}
