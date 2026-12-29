// How an application was approached (PANT-3577), separate from where it was
// sent: the same board can carry a plain apply and a direct conversation with
// the client, and those convert very differently. `applications.channel`
// holds free-form labels that never said which one it was, so approach is its
// own column, set by the owner (`recorded`) or backfilled from the evidence
// below (`backfill-*`). The backfill never overwrites a recorded value.
import type { DatabaseSync } from "node:sqlite";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { ensurePeopleSchema } from "../store/people.js";

export const APPROACHES = ["direct_outreach", "platform_apply", "referral", "inbound"] as const;
export type Approach = (typeof APPROACHES)[number];

export const APPROACH_PROVENANCES = [
  "recorded",
  "backfill-channel-map",
  "backfill-interactions",
  "backfill-channel",
  "backfill-default",
] as const;
export type ApproachProvenance = (typeof APPROACH_PROVENANCES)[number];

export function isApproach(value: unknown): value is Approach {
  return typeof value === "string" && (APPROACHES as readonly string[]).includes(value);
}

/** What one application's approach can be read from. */
export interface ApproachEvidence {
  channel: string;
  submittedAt: string;
  /** person_applications.relation values linked to the gig. */
  personRelations?: readonly string[];
  /** interactions rows for the gig: kind and when it happened. */
  interactions?: readonly { kind: string; occurredAt: string }[];
}

export interface DerivedApproach {
  approach: Approach;
  provenance: Exclude<ApproachProvenance, "recorded">;
}

/** Days after the submission in which an owner-sent message still counts as part of approaching it. */
export const OUTREACH_WINDOW_DAYS = 3;

const REFERRAL = /\b(?:referr(?:al|ed)|intro(?:duction|duced)?|warm)\b/;
const INBOUND = /\b(?:inbound|sourced|headhunt(?:er|ed)?|recruiter[ -]?(?:reach|outreach|ping|dm)|reached[ -]out[ -]to[ -]me|they[ -]reached)\b/;
const DIRECT = /\b(?:direct[ -]?(?:outreach|message|dm|email|pitch)|outreach|cold[ -]?(?:email|message|dm|pitch)?|dm|pitch(?:ed)?|network(?:ing)?)\b/;

function normalizedChannel(channel: string): string {
  return channel.trim().toLowerCase().replace(/[_>/|+]+/g, " ");
}

/**
 * The approach a channel label alone states, or undefined when it names
 * only a place (most labels: "linkedin", "manual", a board id).
 */
export function approachFromChannel(channel: string): Approach | undefined {
  const c = normalizedChannel(channel);
  if (!c) return undefined;
  if (REFERRAL.test(c)) return "referral";
  if (INBOUND.test(c)) return "inbound";
  if (DIRECT.test(c)) return "direct_outreach";
  return undefined;
}

/**
 * The approach of one application, in order of how direct the evidence is:
 * the owner's own label map, a referrer linked to the gig, the first
 * message on the gig coming from the other side before the application, an
 * owner-sent message around the application, words in the channel label,
 * and otherwise a plain platform apply.
 */
export function deriveApproach(
  evidence: ApproachEvidence,
  channelMap: Readonly<Record<string, Approach>> = {},
): DerivedApproach {
  const mapped = lookupChannelMap(evidence.channel, channelMap);
  if (mapped) return { approach: mapped, provenance: "backfill-channel-map" };

  if (evidence.personRelations?.some((r) => r.trim().toLowerCase() === "referrer")) {
    return { approach: "referral", provenance: "backfill-interactions" };
  }
  const submittedMs = Date.parse(evidence.submittedAt);
  const messages = (evidence.interactions ?? [])
    .filter((i) => i.kind === "inbound-message" || i.kind === "outbound-message")
    .map((i) => ({ kind: i.kind, ms: Date.parse(i.occurredAt) }))
    .filter((i) => Number.isFinite(i.ms))
    .sort((a, b) => a.ms - b.ms);
  if (Number.isFinite(submittedMs) && messages.length > 0) {
    const first = messages[0]!;
    if (first.kind === "inbound-message" && first.ms < submittedMs) {
      return { approach: "inbound", provenance: "backfill-interactions" };
    }
    const until = submittedMs + OUTREACH_WINDOW_DAYS * 86_400_000;
    if (messages.some((m) => m.kind === "outbound-message" && m.ms <= until)) {
      return { approach: "direct_outreach", provenance: "backfill-interactions" };
    }
  }
  const fromChannel = approachFromChannel(evidence.channel);
  if (fromChannel) return { approach: fromChannel, provenance: "backfill-channel" };
  return { approach: "platform_apply", provenance: "backfill-default" };
}

function lookupChannelMap(channel: string, channelMap: Readonly<Record<string, Approach>>): Approach | undefined {
  const c = channel.trim().toLowerCase();
  for (const [label, approach] of Object.entries(channelMap)) {
    if (label.trim().toLowerCase() === c && isApproach(approach)) return approach;
  }
  return undefined;
}

interface ApproachScanRow {
  gig_key: string;
  channel: string;
  submitted_at: string;
  approach: string | null;
  approach_provenance: string | null;
}

function evidenceIndex(db: DatabaseSync) {
  ensurePeopleSchema(db);
  const relations = new Map<string, string[]>();
  for (const row of db.prepare("SELECT gig_key, relation FROM person_applications").all() as Array<{ gig_key: string; relation: string }>) {
    const list = relations.get(row.gig_key) ?? [];
    list.push(row.relation);
    relations.set(row.gig_key, list);
  }
  const interactions = new Map<string, { kind: string; occurredAt: string }[]>();
  for (const row of db.prepare(`SELECT gig_key, kind, occurred_at FROM interactions
      WHERE gig_key IS NOT NULL AND kind IN ('inbound-message', 'outbound-message')`).all() as Array<{ gig_key: string; kind: string; occurred_at: string }>) {
    const list = interactions.get(row.gig_key) ?? [];
    list.push({ kind: row.kind, occurredAt: row.occurred_at });
    interactions.set(row.gig_key, list);
  }
  return { relations, interactions };
}

export interface ApproachBackfillResult {
  dryRun: boolean;
  scanned: number;
  filled: number;
  skippedRecorded: number;
  byApproach: Record<Approach, number>;
  byProvenance: Record<Exclude<ApproachProvenance, "recorded">, number>;
}

/**
 * Fills `applications.approach` for every row the owner has not set. A dry
 * run (the default) only counts. Re-running recomputes backfilled rows, so a
 * new channel map or new interactions take effect; recorded rows are never
 * touched.
 */
export function backfillApplicationApproach(
  { dryRun = true, channelMap = {} }: { dryRun?: boolean; channelMap?: Readonly<Record<string, Approach>> } = {},
  opts: DbOption = {},
): ApproachBackfillResult {
  const db = opts.db ?? getDb();
  const scan = (): ApproachBackfillResult => {
    const rows = db.prepare(`SELECT gig_key, channel, submitted_at, approach, approach_provenance
      FROM applications ORDER BY gig_key`).all() as unknown as ApproachScanRow[];
    const { relations, interactions } = evidenceIndex(db);
    const update = dryRun ? undefined : db.prepare(`UPDATE applications SET approach = ?, approach_provenance = ?
      WHERE gig_key = ? AND approach_provenance IS NOT 'recorded'`);
    const byApproach = Object.fromEntries(APPROACHES.map((a) => [a, 0])) as Record<Approach, number>;
    const byProvenance = {
      "backfill-channel-map": 0, "backfill-interactions": 0, "backfill-channel": 0, "backfill-default": 0,
    };
    let filled = 0;
    let skippedRecorded = 0;
    for (const row of rows) {
      if (row.approach_provenance === "recorded") {
        skippedRecorded++;
        continue;
      }
      const derived = deriveApproach({
        channel: row.channel,
        submittedAt: row.submitted_at,
        personRelations: relations.get(row.gig_key),
        interactions: interactions.get(row.gig_key),
      }, channelMap);
      update?.run(derived.approach, derived.provenance, row.gig_key);
      byApproach[derived.approach]++;
      byProvenance[derived.provenance]++;
      filled++;
    }
    return { dryRun, scanned: rows.length, filled, skippedRecorded, byApproach, byProvenance };
  };
  return dryRun ? scan() : withTransaction(db, scan);
}

/** The owner's own word on one application's approach. Wins over any backfill. */
export function setApplicationApproach(gigKey: string, approach: Approach, opts: DbOption = {}): { gigKey: string; approach: Approach } {
  if (!isApproach(approach)) throw new Error(`approach must be one of ${APPROACHES.join(", ")}`);
  const db = opts.db ?? getDb();
  const result = db.prepare("UPDATE applications SET approach = ?, approach_provenance = 'recorded' WHERE gig_key = ?")
    .run(approach, gigKey);
  if (Number(result.changes) !== 1) throw new Error(`No application for gig "${gigKey}"`);
  return { gigKey, approach };
}
