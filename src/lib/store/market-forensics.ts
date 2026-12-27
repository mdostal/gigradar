// Market Forensics: analytics over the store. Repost chains (the same role
// under several listing ids on one board), same-id relists (a listing pulled
// after an application and back under the same id), ghosting cohorts, the
// owner's harvester / aggregator / staffing-agency lists, and a ledger of
// scam and market-weirdness incidents.
//
// CRITICAL PRODUCT INVARIANT:
// This module is STRICTLY ANALYTICS-ONLY (`analytics_only = 1`). It must NEVER
// gate, block, or reject re-applying in check_submit, apply-loop.ts, or queue.ts.
//
// Core/user boundary: no company is named here. Which companies are
// harvesters, aggregators or staffing agencies is the owner's list
// (`Config.marketForensics`), empty by default, matched on whole company
// names (canonicalCompanyKey()), never substrings.
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canonicalCompanyKey, companyRoleKey, sameCompanyRole } from "../apply/dedupe.js";
import { platformPullRates, reportingHistory } from "../metrics/metrics-calc.js";
import type { MarketForensicsConfig } from "../types.js";
import type { ApplicationStage } from "./application-stages.js";
import { listApplicationLedger, listStageHistory } from "./applications.js";
import { getDb, withTransaction } from "./db.js";
import { listGigs, type DbOption } from "./gigs.js";
import { MARKET_FORENSICS_SCHEMA_SQL } from "./schema.js";
import { foldText } from "./text-key.js";

export const ENTITY_KINDS = [
  "employer",
  "staffing_agency",
  "aggregator",
  "platform_harvester",
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export const SCAM_CATEGORIES = [
  "platform_harvest",
  "ghost_repost_loop",
  "impersonation",
  "fabricated_company",
  "pay_to_play",
  "confidential_mode_phish",
  "agency_blast_ring",
  "unnamed_mandate_blast",
  "aggregator_mislabel",
] as const;
export type ScamCategory = (typeof SCAM_CATEGORIES)[number];

export const SCAM_SOURCE_CHANNELS = [
  "email",
  "linkedin",
  "board",
  "manual",
  "scan",
] as const;
export type ScamSourceChannel = (typeof SCAM_SOURCE_CHANNELS)[number];

/** Options every forensics read and rebuild takes: the store plus the owner's company lists. */
export type ForensicsOptions = DbOption & { lists?: MarketForensicsConfig };

function keySet(names: readonly string[] | undefined): Set<string> {
  return new Set((names ?? []).map((n) => canonicalCompanyKey(n)).filter((k) => k.length > 0));
}

/**
 * Which of the owner's lists a company is on, by whole name (case,
 * punctuation and legal suffix aside). Precedence when a name is on several:
 * platform_harvester, aggregator, staffing_agency. Not on any list:
 * employer. With no lists (the default) everything is an employer.
 */
export function classifyEntityKind(
  company: string | null | undefined,
  lists: MarketForensicsConfig = {},
): EntityKind {
  const key = canonicalCompanyKey(company);
  if (!key) return "employer";
  if (keySet(lists.platformHarvesters).has(key)) return "platform_harvester";
  if (keySet(lists.aggregators).has(key)) return "aggregator";
  if (keySet(lists.staffingAgencies).has(key)) return "staffing_agency";
  return "employer";
}

const NOISE_COMPANIES = new Set([
  "united states",
  "united states of america",
  "usa",
  "us",
  "remote",
  "ladders premium locked",
  "premium locked",
  "locked",
  "unknown",
  "unknown company",
  "n a",
  "na",
  "none",
  "null",
  "confidential",
  "confidential company",
  "undisclosed",
  "undisclosed company",
  "stealth",
  "stealth startup",
]);

const PLACEHOLDER_TITLE_PATTERNS = [
  /^\(?title not (shown|available|provided|listed|found)/i,
  /^untitled$/i,
  /^unknown( role| title)?$/i,
  /^n\/?a$/i,
  /^none$/i,
  /^ladders premium locked$/i,
  /^\(not shown.*\)$/i,
];

/** A company field that names no company (a location, a paywall placeholder, "Confidential"). */
export function isNoiseCompany(company: string | null | undefined): boolean {
  if (!company) return true;
  const raw = foldText(company).trim();
  if (!raw) return true;
  if (raw.includes("premium locked")) return true;
  const key = canonicalCompanyKey(company);
  return !key || NOISE_COMPANIES.has(key) || NOISE_COMPANIES.has(raw);
}

/** A title field that names no role. */
export function isPlaceholderTitle(title: string | null | undefined): boolean {
  if (!title) return true;
  const trimmed = title.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_TITLE_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * The grouping key of a repost chain: companyRoleKey() from the
 * cross-channel dedupe, so a chain and an apply-time duplicate mean the
 * same thing. Null for noise companies and placeholder titles. Equal keys
 * are not enough to be one role; rebuildRepostChains() also requires
 * sameCompanyRole() within a chain.
 */
export function repostChainKey(
  company: string | null | undefined,
  title: string | null | undefined,
): string | null {
  if (isNoiseCompany(company) || isPlaceholderTitle(title)) return null;
  return companyRoleKey(company, title);
}

export function ensureMarketForensicsSchema(db: DatabaseSync): void {
  db.exec(MARKET_FORENSICS_SCHEMA_SQL);
  // Tables created by an earlier build of this branch lack the column.
  const cols = db.prepare("PRAGMA table_info(repost_chains)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "same_board_repost_count")) {
    db.exec("ALTER TABLE repost_chains ADD COLUMN same_board_repost_count INTEGER NOT NULL DEFAULT 0");
  }
  // ...and may still hold a person's name and address: drop them.
  const incidentCols = db.prepare("PRAGMA table_info(scam_incidents)").all() as Array<{ name: string }>;
  for (const col of ["sender_name", "sender_email"]) {
    if (incidentCols.some((c) => c.name === col)) db.exec(`ALTER TABLE scam_incidents DROP COLUMN ${col}`);
  }
}

export interface StoredRepostChainMember {
  id: number;
  chainKey: string;
  gigKey: string | null;
  sourceId: string;
  externalId: string | null;
  url: string;
  title: string;
  firstSeenAt: string;
  lastSeenAt: string | null;
  unavailableSince: string | null;
  reappearedAt: string | null;
  appliedAt: string | null;
  applicationStage: string | null;
  evictedReason: string | null;
}

export interface StoredRepostChain {
  chainKey: string;
  company: string;
  normCompany: string;
  title: string;
  normTitle: string;
  entityKind: EntityKind;
  /** Gigs (and manual members) in the chain. */
  listingCount: number;
  distinctUrlCount: number;
  /**
   * Extra listing ids for this role on the same board: per source, distinct
   * listing ids minus one, summed. Copies of the role on two boards, and the
   * alias URLs of a merged gig, are not reposts and do not count.
   */
  sameBoardRepostCount: number;
  /** Listings that were pulled and came back under the same id. */
  reappearedCount: number;
  unavailableCount: number;
  applicationsCount: number;
  responseCount: number;
  interviewCount: number;
  rejectionCount: number;
  evictedDuplicateCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  daysSpan: number;
  avgDaysBetweenReposts: number | null;
  analyticsOnly: boolean;
  notes: string | null;
  updatedAt: string;
  members?: StoredRepostChainMember[];
}

export interface RepostChainFilter {
  entityKind?: EntityKind;
  company?: string;
  minSameBoardReposts?: number;
  reappearedOnly?: boolean;
  includeMembers?: boolean;
  limit?: number;
}

export interface RebuildRepostChainsResult {
  chainsUpserted: number;
  membersUpserted: number;
  chainsRemoved: number;
  totalGigsScanned: number;
  skippedNoiseCount: number;
  analyticsOnly: true;
  updatedAt: string;
}

/**
 * One ledger entry. No person's name or email is stored: only the sender's
 * domain, which says which organisation, not which person.
 */
export interface StoredScamIncident {
  id: string;
  occurredAt: string;
  category: ScamCategory;
  entityName: string;
  senderDomain: string | null;
  platformFunnelSource: string | null;
  platformFunnelTarget: string | null;
  gigKey: string | null;
  url: string | null;
  summary: string;
  evidenceExcerpt: string | null;
  sourceChannel: ScamSourceChannel;
  /** Only ever true with a stored evidence reference (an excerpt or a URL). */
  verified: boolean;
  createdAt: string;
}

export interface RecordScamIncidentInput {
  id?: string;
  occurredAt?: string;
  category: ScamCategory;
  entityName: string;
  /** Used only to derive the domain; the address itself is never stored. */
  senderEmail?: string | null;
  senderDomain?: string | null;
  platformFunnelSource?: string | null;
  platformFunnelTarget?: string | null;
  gigKey?: string | null;
  url?: string | null;
  summary: string;
  evidenceExcerpt?: string | null;
  sourceChannel?: ScamSourceChannel;
  /** Default false. True requires an evidence excerpt or a URL (given now or already stored). */
  verified?: boolean;
}

export interface ScamIncidentFilter {
  category?: ScamCategory;
  entityName?: string;
  sourceChannel?: ScamSourceChannel;
  verifiedOnly?: boolean;
  limit?: number;
}

export interface ForensicsKpis {
  totalGigs: number;
  /** Listings currently pulled from their board. */
  unavailableCount: number;
  unavailablePct: number;
  /** Listings that were pulled and came back under the same id. */
  reappearedCount: number;
  reappearedPct: number;
  /** Roles under two or more listing ids on one board. */
  multiIdRoleCount: number;
  totalRepostChains: number;
  totalScamIncidents: number;
  verifiedScamIncidents: number;
  platformHarvesterGigs: number;
  platformHarvesterApps: number;
}

export interface TopReposterRow {
  company: string;
  normCompany: string;
  entityKind: EntityKind;
  roleCount: number;
  sameBoardReposts: number;
  reappearedCount: number;
  applicationsCount: number;
  interviewCount: number;
  rejectionCount: number;
}

/**
 * Outcomes of a set of applications. Every application falls in exactly one
 * of noResponse (silent + expired), rejected, positive, withdrawn.
 */
export interface OutcomeBreakdown {
  total: number;
  /** No reply: still applied / viewed / ghosted (silent) or the listing was pulled without a reply (expired). */
  noResponse: number;
  silent: number;
  expired: number;
  rejected: number;
  /** Assessment, screen, proposed, interview, offer. */
  positive: number;
  /** Withdrawn by the applicant: neither ghosting nor a reply. */
  withdrawn: number;
  /** noResponse / total, percent. */
  noResponsePct: number;
}

/** No-response applications by days since submission; undated rows (date_known = 0) are left out of the bands. */
export interface AgeBands {
  "0-7": number;
  "8-14": number;
  "15-30": number;
  "over-30": number;
  /** Dated no-response applications: the denominator of the bands. */
  dated: number;
  /** No-response applications whose submission date is unknown. */
  undated: number;
}

export interface GhostingReport {
  definition: string;
  /** All applications: the headline. */
  all: OutcomeBreakdown;
  ageBands: AgeBands;
  /**
   * Disjoint cohorts by listing pattern; their totals add up to all.total.
   * - sameIdRelist: applied, then the listing was pulled and came back under the same id.
   * - sameIdRelistUndated: the listing came back under the same id, but the application date is unknown, so the order is not.
   * - multiIdRepost: the role is under 2+ listing ids on one board (not in a relist cohort).
   * - singlePosting: everything else.
   */
  cohorts: {
    sameIdRelist: OutcomeBreakdown & { reapplied: number };
    sameIdRelistUndated: OutcomeBreakdown;
    multiIdRepost: OutcomeBreakdown;
    singlePosting: OutcomeBreakdown;
  };
}

/** Pulled applications per board, from `platformPullRates()` (the numbers /metrics shows). */
export interface PullReconciliation {
  definition: string;
  applications: number;
  pulls: number;
  pullRatePct: number;
  byPlatform: Array<{ platform: string; applications: number; pulls: number; pullRatePct: number }>;
}

export interface PlatformHarvesterEntry {
  platform: string;
  normCompany: string;
  /** owner_list: on the owner's list; otherwise known only from incidents, verified or not. */
  basis: "owner_list" | "verified_incident" | "unverified_incident";
  verified: boolean;
  gigCount: number;
  appCount: number;
  incidentCount: number;
  chainCount: number;
  reappearedCount: number;
}

export interface PlatformFunnelPair {
  source: string;
  target: string;
  incidentCount: number;
  verifiedCount: number;
  latestOccurredAt: string;
}

export interface PlatformHarvesterFunnels {
  platforms: PlatformHarvesterEntry[];
  funnels: PlatformFunnelPair[];
}

export interface ScamCategoryCount {
  category: ScamCategory;
  count: number;
  verifiedCount: number;
}

export interface ScamTaxonomy {
  byCategory: ScamCategoryCount[];
  /** Verified incidents only. Empty in an anonymized export. */
  recentIncidents: StoredScamIncident[];
}

export interface MarketForensicsReport {
  generatedAt: string;
  analyticsOnly: true;
  anonymized: boolean;
  kpis: ForensicsKpis;
  ghosting: GhostingReport;
  pulls: PullReconciliation;
  topReposters: TopReposterRow[];
  platformHarvesterFunnels: PlatformHarvesterFunnels;
  scamTaxonomy: ScamTaxonomy;
  topChains: StoredRepostChain[];
}

function dbOf(opts?: DbOption): DatabaseSync {
  const db = opts?.db ?? getDb();
  ensureMarketForensicsSchema(db);
  return db;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return round1((part / total) * 100);
}

const POSITIVE_STAGES = new Set(["assessment", "screen", "proposed", "interview", "offer"]);
const INTERVIEW_STAGES = new Set(["screen", "proposed", "interview", "offer"]);

type Outcome = "silent" | "expired" | "rejected" | "positive" | "withdrawn";

/** One application's outcome under the founder's definition (12/16): no reply, including a pulled listing, is ghosting. */
function classifyApplicationOutcome(
  stage: string | null | undefined,
  gigStatus: string | null | undefined,
  outcomeReason: string | null | undefined,
): Outcome {
  if ((stage && POSITIVE_STAGES.has(stage)) || gigStatus === "interview") return "positive";
  if (stage === "rejected" || outcomeReason === "rejected") return "rejected";
  if (stage === "withdrawn") return "withdrawn";
  // The expired stage stores outcome "withdrawn" on the gig (outcomeForStage()), so the stage decides first.
  if (stage === "expired") return "expired";
  if (outcomeReason === "withdrawn") return "withdrawn";
  return "silent";
}

interface RawMember {
  gigKey: string | null;
  sourceId: string;
  externalId: string | null;
  url: string;
  company: string;
  title: string;
  firstSeenAt: string;
  lastSeenAt: string | null;
  unavailableSince: string | null;
  reappearedAt: string | null;
  appliedAt: string | null;
  applicationStage: string | null;
  evictedReason: string | null;
  gigStatus: string | null;
  outcomeReason: string | null;
  hasInboundReply: boolean;
  isManualPreserved: boolean;
}

interface Cluster {
  chainKey: string;
  company: string;
  title: string;
  members: RawMember[];
  hasManualMember: boolean;
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function computeAvgDaysBetweenReposts(members: RawMember[]): number | null {
  const firstSeenTimestamps = members
    .map((m) => parseMs(m.firstSeenAt))
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);

  if (firstSeenTimestamps.length >= 2) {
    const spanMs = firstSeenTimestamps[firstSeenTimestamps.length - 1]! - firstSeenTimestamps[0]!;
    if (spanMs >= 0) {
      return round1(spanMs / ((firstSeenTimestamps.length - 1) * 86_400_000));
    }
  }

  const reappearGaps: number[] = [];
  for (const m of members) {
    const reappearedMs = parseMs(m.reappearedAt);
    const baselineMs = parseMs(m.unavailableSince) ?? parseMs(m.firstSeenAt);
    if (reappearedMs !== null && baselineMs !== null && reappearedMs >= baselineMs) {
      reappearGaps.push((reappearedMs - baselineMs) / 86_400_000);
    }
  }
  if (reappearGaps.length > 0) {
    const sum = reappearGaps.reduce((a, b) => a + b, 0);
    return round1(sum / reappearGaps.length);
  }
  return null;
}

/** Per board, distinct listing ids minus one, summed over boards. */
function sameBoardReposts(members: RawMember[]): number {
  const idsBySource = new Map<string, Set<string>>();
  for (const m of members) {
    if (m.isManualPreserved) continue;
    const ids = idsBySource.get(m.sourceId) ?? new Set<string>();
    ids.add(m.externalId ?? m.url);
    idsBySource.set(m.sourceId, ids);
  }
  let extra = 0;
  for (const ids of idsBySource.values()) extra += Math.max(0, ids.size - 1);
  return extra;
}

/**
 * Splits postings that share companyRoleKey() into chains whose members are
 * pairwise sameCompanyRole() ("(Remote - EMEA)" and "(Remote - APAC)" are two
 * roles). Greedy, in first-seen order, so the split is stable across runs.
 */
function clusterByRole(key: string, members: RawMember[]): Cluster[] {
  const clusters: Cluster[] = [];
  for (const m of members) {
    const role = { company: m.company, role: m.title };
    const home = clusters.find((c) =>
      c.members.every((o) => sameCompanyRole(role, { company: o.company, role: o.title })),
    );
    if (home) {
      home.members.push(m);
      if (m.isManualPreserved) home.hasManualMember = true;
    } else {
      clusters.push({
        chainKey: clusters.length === 0 ? key : `${key}#${clusters.length + 1}`,
        company: m.company,
        title: m.title,
        members: [m],
        hasManualMember: m.isManualPreserved,
      });
    }
  }
  return clusters;
}

/**
 * Scans `gigs` + `applications` (plus historical `apply_queue` duplicate
 * evictions), groups postings into chains by companyRoleKey() and
 * sameCompanyRole(), and upserts `repost_chains` and `repost_chain_members`.
 * Merged alias URLs of one gig are the same role, not reposts, and are not
 * members. A chain is kept when it has a same-board repost, a same-id
 * relist, an owner-listed harvester, or a manual member.
 *
 * Strictly analytics-only (`analytics_only = 1`). Preserves existing `notes`
 * and manual/email-imported members (`gig_key IS NULL`).
 */
export function rebuildRepostChains(
  opts?: ForensicsOptions & { now?: string },
): RebuildRepostChainsResult {
  const db = dbOf(opts);
  const nowIso = opts?.now ?? new Date().toISOString();
  const lists = opts?.lists ?? {};

  return withTransaction(db, () => {
    const existingChainRows = db
      .prepare(`SELECT chain_key, company, title, notes FROM repost_chains`)
      .all() as Array<{ chain_key: string; company: string; title: string; notes: string | null }>;
    const existingChain = new Map(existingChainRows.map((r) => [r.chain_key, r]));

    // Preserve manual / email-imported members (gig_key IS NULL) under their chain.
    const manualMembers = db
      .prepare(
        `SELECT chain_key, source_id, external_id, url, title, first_seen_at, last_seen_at,
                unavailable_since, reappeared_at, applied_at, application_stage, evicted_reason
         FROM repost_chain_members
         WHERE gig_key IS NULL`,
      )
      .all() as Array<{
      chain_key: string;
      source_id: string;
      external_id: string | null;
      url: string;
      title: string;
      first_seen_at: string;
      last_seen_at: string | null;
      unavailable_since: string | null;
      reappeared_at: string | null;
      applied_at: string | null;
      application_stage: string | null;
      evicted_reason: string | null;
    }>;

    const evictedByGigKey = new Map<string, string>();
    try {
      const queueRows = db
        .prepare(
          `SELECT gig_key FROM apply_queue
           WHERE duplicate_of IS NOT NULL OR last_status = 'duplicate'`,
        )
        .all() as Array<{ gig_key: string }>;
      for (const q of queueRows) evictedByGigKey.set(q.gig_key, "apply_queue_duplicate");
    } catch {
      // apply_queue might not exist in minimal unit-test schemas
    }

    const gigRows = db
      .prepare(
        `SELECT g.key, g.source_id, g.external_id, g.title, g.company, g.url,
                g.status, g.outcome_reason, g.first_seen, g.last_seen,
                g.unavailable_since, g.reappeared_at,
                a.submitted_at AS applied_at, a.stage AS application_stage,
                a.last_inbound_message_at
         FROM gigs g
         LEFT JOIN applications a ON a.gig_key = g.key
         ORDER BY g.first_seen ASC, g.key ASC`,
      )
      .all() as Array<{
      key: string;
      source_id: string;
      external_id: string;
      title: string;
      company: string | null;
      url: string;
      status: string;
      outcome_reason: string | null;
      first_seen: string;
      last_seen: string;
      unavailable_since: string | null;
      reappeared_at: string | null;
      applied_at: string | null;
      application_stage: string | null;
      last_inbound_message_at: string | null;
    }>;

    const byKey = new Map<string, RawMember[]>();
    let skippedNoiseCount = 0;
    for (const g of gigRows) {
      const key = repostChainKey(g.company, g.title);
      if (!key) {
        skippedNoiseCount += 1;
        continue;
      }
      const list = byKey.get(key) ?? [];
      list.push({
        gigKey: g.key,
        sourceId: g.source_id,
        externalId: g.external_id,
        url: g.url.trim(),
        company: g.company!.trim(),
        title: g.title.trim(),
        firstSeenAt: g.first_seen,
        lastSeenAt: g.last_seen,
        unavailableSince: g.unavailable_since,
        reappearedAt: g.reappeared_at,
        appliedAt: g.applied_at,
        applicationStage: g.application_stage,
        evictedReason: evictedByGigKey.get(g.key) ?? null,
        gigStatus: g.status,
        outcomeReason: g.outcome_reason,
        hasInboundReply: Boolean(g.last_inbound_message_at),
        isManualPreserved: false,
      });
      byKey.set(key, list);
    }

    const clusters = new Map<string, Cluster>();
    for (const [key, members] of byKey) {
      for (const c of clusterByRole(key, members)) clusters.set(c.chainKey, c);
    }
    for (const m of manualMembers) {
      const meta = existingChain.get(m.chain_key);
      if (!meta) continue;
      let c = clusters.get(m.chain_key);
      if (!c) {
        c = { chainKey: m.chain_key, company: meta.company, title: meta.title, members: [], hasManualMember: true };
        clusters.set(m.chain_key, c);
      }
      c.hasManualMember = true;
      c.members.push({
        gigKey: null,
        sourceId: m.source_id,
        externalId: m.external_id,
        url: m.url.trim(),
        company: c.company,
        title: m.title,
        firstSeenAt: m.first_seen_at,
        lastSeenAt: m.last_seen_at,
        unavailableSince: m.unavailable_since,
        reappearedAt: m.reappeared_at,
        appliedAt: m.applied_at,
        applicationStage: m.application_stage,
        evictedReason: m.evicted_reason,
        gigStatus: null,
        outcomeReason: null,
        hasInboundReply: false,
        isManualPreserved: true,
      });
    }

    const upsertChainStmt = db.prepare(`
      INSERT INTO repost_chains (
        chain_key, company, norm_company, title, norm_title, entity_kind,
        listing_count, distinct_url_count, same_board_repost_count, reappeared_count, unavailable_count,
        applications_count, response_count, interview_count, rejection_count,
        evicted_duplicate_count, first_seen_at, last_seen_at, days_span,
        avg_days_between_reposts, analytics_only, notes, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(chain_key) DO UPDATE SET
        company = excluded.company,
        norm_company = excluded.norm_company,
        title = excluded.title,
        norm_title = excluded.norm_title,
        entity_kind = excluded.entity_kind,
        listing_count = excluded.listing_count,
        distinct_url_count = excluded.distinct_url_count,
        same_board_repost_count = excluded.same_board_repost_count,
        reappeared_count = excluded.reappeared_count,
        unavailable_count = excluded.unavailable_count,
        applications_count = excluded.applications_count,
        response_count = excluded.response_count,
        interview_count = excluded.interview_count,
        rejection_count = excluded.rejection_count,
        evicted_duplicate_count = excluded.evicted_duplicate_count,
        first_seen_at = excluded.first_seen_at,
        last_seen_at = excluded.last_seen_at,
        days_span = excluded.days_span,
        avg_days_between_reposts = excluded.avg_days_between_reposts,
        analytics_only = 1,
        notes = COALESCE(repost_chains.notes, excluded.notes),
        updated_at = excluded.updated_at
    `);

    const upsertMemberStmt = db.prepare(`
      INSERT INTO repost_chain_members (
        chain_key, gig_key, source_id, external_id, url, title,
        first_seen_at, last_seen_at, unavailable_since, reappeared_at,
        applied_at, application_stage, evicted_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chain_key, url) DO UPDATE SET
        gig_key = excluded.gig_key,
        source_id = excluded.source_id,
        external_id = excluded.external_id,
        title = excluded.title,
        first_seen_at = excluded.first_seen_at,
        last_seen_at = excluded.last_seen_at,
        unavailable_since = excluded.unavailable_since,
        reappeared_at = excluded.reappeared_at,
        applied_at = excluded.applied_at,
        application_stage = excluded.application_stage,
        evicted_reason = excluded.evicted_reason
      WHERE repost_chain_members.gig_key IS NOT NULL
    `);
    const gigBackedStmt = db.prepare(
      `SELECT id, url FROM repost_chain_members WHERE chain_key = ? AND gig_key IS NOT NULL`,
    );
    const deleteMemberStmt = db.prepare(`DELETE FROM repost_chain_members WHERE id = ?`);

    const qualifyingChainKeys = new Set<string>();
    let chainsUpserted = 0;
    let membersUpserted = 0;

    for (const c of clusters.values()) {
      const members = c.members;
      if (members.length === 0) continue;

      const entityKind = classifyEntityKind(c.company, lists);
      const repostCount = sameBoardReposts(members);
      const reappearedCount = members.filter((m) => m.reappearedAt !== null).length;
      const unavailableCount = members.filter((m) => m.unavailableSince !== null).length;

      const qualifies =
        repostCount >= 1 ||
        reappearedCount >= 1 ||
        entityKind === "platform_harvester" ||
        c.hasManualMember;
      if (!qualifies) continue;
      qualifyingChainKeys.add(c.chainKey);

      const applied = members.filter((m) => m.appliedAt !== null);
      const responseCount = applied.filter(
        (m) =>
          classifyApplicationOutcome(m.applicationStage, m.gigStatus, m.outcomeReason) === "positive" ||
          classifyApplicationOutcome(m.applicationStage, m.gigStatus, m.outcomeReason) === "rejected" ||
          m.hasInboundReply,
      ).length;
      const interviewCount = applied.filter(
        (m) =>
          (m.applicationStage !== null && INTERVIEW_STAGES.has(m.applicationStage)) ||
          m.gigStatus === "interview",
      ).length;
      const rejectionCount = applied.filter(
        (m) => m.applicationStage === "rejected" || m.outcomeReason === "rejected",
      ).length;
      const evictedDuplicateCount = members.filter((m) => m.evictedReason).length;

      const firstSeenAt = members.map((m) => m.firstSeenAt).sort()[0] ?? nowIso;
      const lastSeenAt =
        members.map((m) => m.lastSeenAt ?? m.firstSeenAt).sort().at(-1) ?? firstSeenAt;
      const firstMs = parseMs(firstSeenAt);
      const lastMs = parseMs(lastSeenAt);
      const daysSpan =
        firstMs !== null && lastMs !== null && lastMs >= firstMs
          ? Math.floor((lastMs - firstMs) / 86_400_000)
          : 0;

      upsertChainStmt.run(
        c.chainKey,
        c.company,
        canonicalCompanyKey(c.company),
        c.title,
        c.chainKey.split("|").slice(1).join("|").replace(/#\d+$/, ""),
        entityKind,
        members.length,
        new Set(members.map((m) => m.url)).size,
        repostCount,
        reappearedCount,
        unavailableCount,
        applied.length,
        responseCount,
        interviewCount,
        rejectionCount,
        evictedDuplicateCount,
        firstSeenAt,
        lastSeenAt,
        daysSpan,
        computeAvgDaysBetweenReposts(members),
        existingChain.get(c.chainKey)?.notes ?? null,
        nowIso,
      );
      chainsUpserted += 1;

      const activeGigUrls = new Set<string>();
      for (const m of members) {
        if (m.isManualPreserved) continue;
        activeGigUrls.add(m.url);
        upsertMemberStmt.run(
          c.chainKey,
          m.gigKey,
          m.sourceId,
          m.externalId,
          m.url,
          m.title,
          m.firstSeenAt,
          m.lastSeenAt,
          m.unavailableSince,
          m.reappearedAt,
          m.appliedAt,
          m.applicationStage,
          m.evictedReason,
        );
        membersUpserted += 1;
      }

      // Prune stale gig-backed members (never gig_key IS NULL).
      for (const row of gigBackedStmt.all(c.chainKey) as Array<{ id: number; url: string }>) {
        if (!activeGigUrls.has(row.url)) deleteMemberStmt.run(row.id);
      }
    }

    // Remove chains that no longer qualify and carry neither notes nor manual members.
    let chainsRemoved = 0;
    const deleteChainStmt = db.prepare(`DELETE FROM repost_chains WHERE chain_key = ?`);
    const deleteChainMembersStmt = db.prepare(`DELETE FROM repost_chain_members WHERE chain_key = ?`);
    const manualCountStmt = db.prepare(
      `SELECT COUNT(*) AS cnt FROM repost_chain_members WHERE chain_key = ? AND gig_key IS NULL`,
    );
    for (const row of existingChainRows) {
      if (qualifyingChainKeys.has(row.chain_key)) continue;
      if (row.notes && row.notes.trim().length > 0) continue;
      if ((manualCountStmt.get(row.chain_key) as { cnt: number }).cnt > 0) continue;
      deleteChainMembersStmt.run(row.chain_key);
      deleteChainStmt.run(row.chain_key);
      chainsRemoved += 1;
    }

    return {
      chainsUpserted,
      membersUpserted,
      chainsRemoved,
      totalGigsScanned: gigRows.length,
      skippedNoiseCount,
      analyticsOnly: true,
      updatedAt: nowIso,
    };
  });
}

interface ChainRow {
  chain_key: string;
  company: string;
  norm_company: string;
  title: string;
  norm_title: string;
  entity_kind: EntityKind;
  listing_count: number;
  distinct_url_count: number;
  same_board_repost_count: number;
  reappeared_count: number;
  unavailable_count: number;
  applications_count: number;
  response_count: number;
  interview_count: number;
  rejection_count: number;
  evicted_duplicate_count: number;
  first_seen_at: string;
  last_seen_at: string;
  days_span: number;
  avg_days_between_reposts: number | null;
  analytics_only: number;
  notes: string | null;
  updated_at: string;
}

interface MemberRow {
  id: number;
  chain_key: string;
  gig_key: string | null;
  source_id: string;
  external_id: string | null;
  url: string;
  title: string;
  first_seen_at: string;
  last_seen_at: string | null;
  unavailable_since: string | null;
  reappeared_at: string | null;
  applied_at: string | null;
  application_stage: string | null;
  evicted_reason: string | null;
}

function mapMemberRow(r: MemberRow): StoredRepostChainMember {
  return {
    id: r.id,
    chainKey: r.chain_key,
    gigKey: r.gig_key,
    sourceId: r.source_id,
    externalId: r.external_id,
    url: r.url,
    title: r.title,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    unavailableSince: r.unavailable_since,
    reappearedAt: r.reappeared_at,
    appliedAt: r.applied_at,
    applicationStage: r.application_stage,
    evictedReason: r.evicted_reason,
  };
}

function mapChainRow(r: ChainRow, members?: StoredRepostChainMember[]): StoredRepostChain {
  const mapped: StoredRepostChain = {
    chainKey: r.chain_key,
    company: r.company,
    normCompany: r.norm_company,
    title: r.title,
    normTitle: r.norm_title,
    entityKind: r.entity_kind,
    listingCount: r.listing_count,
    distinctUrlCount: r.distinct_url_count,
    sameBoardRepostCount: r.same_board_repost_count,
    reappearedCount: r.reappeared_count,
    unavailableCount: r.unavailable_count,
    applicationsCount: r.applications_count,
    responseCount: r.response_count,
    interviewCount: r.interview_count,
    rejectionCount: r.rejection_count,
    evictedDuplicateCount: r.evicted_duplicate_count,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    daysSpan: r.days_span,
    avgDaysBetweenReposts: r.avg_days_between_reposts,
    analyticsOnly: r.analytics_only === 1,
    notes: r.notes,
    updatedAt: r.updated_at,
  };
  if (members) mapped.members = members;
  return mapped;
}

const CHAIN_ORDER = "same_board_repost_count DESC, reappeared_count DESC, last_seen_at DESC, chain_key ASC";

export function listRepostChains(
  filter: RepostChainFilter = {},
  opts?: DbOption,
): StoredRepostChain[] {
  const db = dbOf(opts);
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (filter.entityKind) {
    where.push("entity_kind = ?");
    params.push(filter.entityKind);
  }
  if (filter.company && filter.company.trim()) {
    const q = `%${foldText(filter.company.trim())}%`;
    where.push("(LOWER(company) LIKE ? OR norm_company LIKE ?)");
    params.push(q, q);
  }
  if (typeof filter.minSameBoardReposts === "number") {
    where.push("same_board_repost_count >= ?");
    params.push(filter.minSameBoardReposts);
  }
  if (filter.reappearedOnly) {
    where.push("reappeared_count >= 1");
  }

  const sql = `
    SELECT * FROM repost_chains
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY ${CHAIN_ORDER}
    LIMIT ?
  `;
  params.push(filter.limit ?? 50);

  const rows = db.prepare(sql).all(...params) as unknown as ChainRow[];
  if (!filter.includeMembers || rows.length === 0) {
    return rows.map((r) => mapChainRow(r));
  }

  const memberStmt = db.prepare(
    `SELECT * FROM repost_chain_members WHERE chain_key = ? ORDER BY first_seen_at ASC, id ASC`,
  );
  return rows.map((r) => {
    const members = (memberStmt.all(r.chain_key) as unknown as MemberRow[]).map(mapMemberRow);
    return mapChainRow(r, members);
  });
}

interface ScamIncidentRow {
  id: string;
  occurred_at: string;
  category: ScamCategory;
  entity_name: string;
  sender_domain: string | null;
  platform_funnel_source: string | null;
  platform_funnel_target: string | null;
  gig_key: string | null;
  url: string | null;
  summary: string;
  evidence_excerpt: string | null;
  source_channel: ScamSourceChannel;
  verified: number;
  created_at: string;
}

function mapIncidentRow(r: ScamIncidentRow): StoredScamIncident {
  return {
    id: r.id,
    occurredAt: r.occurred_at,
    category: r.category,
    entityName: r.entity_name,
    senderDomain: r.sender_domain,
    platformFunnelSource: r.platform_funnel_source,
    platformFunnelTarget: r.platform_funnel_target,
    gigKey: r.gig_key,
    url: r.url,
    summary: r.summary,
    evidenceExcerpt: r.evidence_excerpt,
    sourceChannel: r.source_channel,
    verified: r.verified === 1,
    createdAt: r.created_at,
  };
}

function extractDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return email.slice(at + 1).trim().toLowerCase() || null;
}

function deriveIncidentId(input: RecordScamIncidentInput, occurredAt: string, senderDomain: string | null): string {
  const hash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        input.category,
        foldText(input.entityName.trim()),
        occurredAt.slice(0, 10),
        (input.url ?? senderDomain ?? input.summary.slice(0, 80)).trim().toLowerCase(),
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  return `inc_${hash}`;
}

const INCIDENT_COLUMNS = `id, occurred_at, category, entity_name, sender_domain,
  platform_funnel_source, platform_funnel_target, gig_key, url, summary,
  evidence_excerpt, source_channel, verified, created_at`;

/**
 * Creates or updates an incident. Unverified unless `verified: true` is
 * asked for AND an evidence excerpt or URL is given or already stored;
 * asking without one throws. Re-recording an id fills in what is given and
 * keeps what is not: an omitted field never nulls a stored one, and a
 * verified incident stays verified. A sender's email address is reduced to
 * its domain; no name or address is stored.
 */
export function recordScamIncident(
  input: RecordScamIncidentInput,
  opts?: DbOption & { now?: string },
): StoredScamIncident {
  const db = dbOf(opts);
  if (!(SCAM_CATEGORIES as readonly string[]).includes(input.category)) {
    throw new Error(`Invalid scam incident category "${input.category}"`);
  }
  const sourceChannel = input.sourceChannel ?? null;
  if (sourceChannel !== null && !(SCAM_SOURCE_CHANNELS as readonly string[]).includes(sourceChannel)) {
    throw new Error(`Invalid scam incident sourceChannel "${sourceChannel}"`);
  }
  const entityName = input.entityName.trim();
  if (!entityName) throw new Error("recordScamIncident: entityName is required");
  const summary = input.summary.trim();
  if (!summary) throw new Error("recordScamIncident: summary is required");

  const nowIso = opts?.now ?? new Date().toISOString();
  const occurredAtInput = input.occurredAt?.trim() || null;
  const senderDomain =
    input.senderDomain?.trim().toLowerCase() || extractDomain(input.senderEmail?.trim()) || null;
  const id = input.id?.trim() || deriveIncidentId(input, occurredAtInput ?? nowIso, senderDomain);
  const url = input.url?.trim() || null;
  const evidenceExcerpt = input.evidenceExcerpt?.trim() || null;

  return withTransaction(db, () => {
    const existing = db.prepare(`SELECT * FROM scam_incidents WHERE id = ?`).get(id) as
      | ScamIncidentRow
      | undefined;
    const hasEvidence = Boolean(url ?? evidenceExcerpt ?? existing?.url ?? existing?.evidence_excerpt);
    if (input.verified === true && !hasEvidence) {
      throw new Error(
        "recordScamIncident: verified requires an evidenceExcerpt or url (none given or stored)",
      );
    }
    const verified = existing?.verified === 1 || input.verified === true ? 1 : 0;

    db.prepare(
      `INSERT INTO scam_incidents (${INCIDENT_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         occurred_at = COALESCE(?, scam_incidents.occurred_at),
         category = excluded.category,
         entity_name = excluded.entity_name,
         sender_domain = COALESCE(excluded.sender_domain, scam_incidents.sender_domain),
         platform_funnel_source = COALESCE(excluded.platform_funnel_source, scam_incidents.platform_funnel_source),
         platform_funnel_target = COALESCE(excluded.platform_funnel_target, scam_incidents.platform_funnel_target),
         gig_key = COALESCE(excluded.gig_key, scam_incidents.gig_key),
         url = COALESCE(excluded.url, scam_incidents.url),
         summary = excluded.summary,
         evidence_excerpt = COALESCE(excluded.evidence_excerpt, scam_incidents.evidence_excerpt),
         source_channel = COALESCE(?, scam_incidents.source_channel),
         verified = excluded.verified`,
    ).run(
      id,
      occurredAtInput ?? nowIso,
      input.category,
      entityName,
      senderDomain,
      input.platformFunnelSource?.trim() || null,
      input.platformFunnelTarget?.trim() || null,
      input.gigKey?.trim() || null,
      url,
      summary,
      evidenceExcerpt,
      sourceChannel ?? "email",
      verified,
      nowIso,
      occurredAtInput,
      sourceChannel,
    );

    return mapIncidentRow(
      db.prepare(`SELECT * FROM scam_incidents WHERE id = ?`).get(id) as unknown as ScamIncidentRow,
    );
  });
}

export function listScamIncidents(
  filter: ScamIncidentFilter = {},
  opts?: DbOption,
): StoredScamIncident[] {
  const db = dbOf(opts);
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (filter.category) {
    where.push("category = ?");
    params.push(filter.category);
  }
  if (filter.entityName && filter.entityName.trim()) {
    where.push("LOWER(entity_name) LIKE ?");
    params.push(`%${filter.entityName.trim().toLowerCase()}%`);
  }
  if (filter.sourceChannel) {
    where.push("source_channel = ?");
    params.push(filter.sourceChannel);
  }
  if (filter.verifiedOnly) {
    where.push("verified = 1");
  }

  const sql = `
    SELECT ${INCIDENT_COLUMNS} FROM scam_incidents
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY occurred_at DESC, created_at DESC, id ASC
    LIMIT ?
  `;
  params.push(filter.limit ?? 50);

  const rows = db.prepare(sql).all(...params) as unknown as ScamIncidentRow[];
  return rows.map(mapIncidentRow);
}

type OutcomeCounts = Record<Outcome, number>;
const emptyCounts = (): OutcomeCounts => ({ silent: 0, expired: 0, rejected: 0, positive: 0, withdrawn: 0 });

function breakdown(c: OutcomeCounts): OutcomeBreakdown {
  const total = c.silent + c.expired + c.rejected + c.positive + c.withdrawn;
  const noResponse = c.silent + c.expired;
  return {
    total,
    noResponse,
    silent: c.silent,
    expired: c.expired,
    rejected: c.rejected,
    positive: c.positive,
    withdrawn: c.withdrawn,
    noResponsePct: pct(noResponse, total),
  };
}

export const GHOSTING_DEFINITION =
  "An application with no reply counts as ghosted, from the day it was sent, including when the listing was pulled without a reply (stage expired). Replies are rejections and positive stages (assessment, screen, proposed, interview, offer). Withdrawn applications are neither. Headline = no response / all applications; age bands are a breakdown, not a filter.";

export const PULL_DEFINITION =
  "An application whose listing the employer closed without a decision (outcome client-pulled, scope-removed or archived-inactive), as counted by platformPullRates() for /metrics. The expired stage (the listing disappeared after applying) is reported under ghosting, not here.";

const DAY_MS = 86_400_000;

function ageBand(days: number): keyof Omit<AgeBands, "dated" | "undated"> {
  if (days <= 7) return "0-7";
  if (days <= 14) return "8-14";
  if (days <= 30) return "15-30";
  return "over-30";
}

export function getMarketForensicsReport(
  opts?: ForensicsOptions & { topLimit?: number; now?: string },
): MarketForensicsReport {
  const db = dbOf(opts);
  const generatedAt = opts?.now ?? new Date().toISOString();
  const nowMs = Date.parse(generatedAt);
  const topLimit = opts?.topLimit ?? 15;
  const lists = opts?.lists ?? {};

  // 1. Listings
  const gigsRows = db
    .prepare(`SELECT key, company, unavailable_since, reappeared_at FROM gigs`)
    .all() as Array<{
    key: string;
    company: string | null;
    unavailable_since: string | null;
    reappeared_at: string | null;
  }>;

  const platformStatsMap = new Map<string, PlatformHarvesterEntry>();
  const ensurePlatformEntry = (name: string, basis: PlatformHarvesterEntry["basis"]) => {
    const norm = canonicalCompanyKey(name) || foldText(name).trim();
    let entry = platformStatsMap.get(norm);
    if (!entry) {
      entry = {
        platform: name.trim(),
        normCompany: norm,
        basis,
        verified: basis !== "unverified_incident",
        gigCount: 0,
        appCount: 0,
        incidentCount: 0,
        chainCount: 0,
        reappearedCount: 0,
      };
      platformStatsMap.set(norm, entry);
    } else if (basis !== "unverified_incident" && entry.basis === "unverified_incident") {
      entry.basis = basis;
      entry.verified = true;
    }
    return entry;
  };
  const isHarvester = (company: string | null) =>
    company !== null && classifyEntityKind(company, lists) === "platform_harvester";

  let unavailableCount = 0;
  let reappearedCount = 0;
  let platformHarvesterGigs = 0;
  for (const g of gigsRows) {
    if (g.unavailable_since !== null) unavailableCount += 1;
    if (g.reappeared_at !== null) reappearedCount += 1;
    if (isHarvester(g.company)) {
      platformHarvesterGigs += 1;
      const entry = ensurePlatformEntry(g.company!, "owner_list");
      entry.gigCount += 1;
      if (g.reappeared_at !== null) entry.reappearedCount += 1;
    }
  }

  // 2. Chains (as last synced)
  const allChainRows = db
    .prepare(`SELECT * FROM repost_chains ORDER BY ${CHAIN_ORDER}`)
    .all() as unknown as ChainRow[];
  const multiIdRoleCount = allChainRows.filter((c) => c.same_board_repost_count >= 1).length;
  for (const c of allChainRows) {
    if (isHarvester(c.company)) ensurePlatformEntry(c.company, "owner_list").chainCount += 1;
  }

  const gigInMultiIdChain = new Set<string>();
  for (const r of db
    .prepare(
      `SELECT m.gig_key FROM repost_chain_members m
       JOIN repost_chains c ON c.chain_key = m.chain_key
       WHERE m.gig_key IS NOT NULL AND c.same_board_repost_count >= 1`,
    )
    .all() as Array<{ gig_key: string }>) {
    gigInMultiIdChain.add(r.gig_key);
  }

  // 3. Repeat reposters: same-board reposts and same-id relists; staffing agencies left out
  // (one agency name covers many clients, so its "reposts" are different roles).
  const byCompany = new Map<string, TopReposterRow>();
  for (const c of allChainRows) {
    const kind = classifyEntityKind(c.company, lists);
    if (kind === "staffing_agency") continue;
    if (c.same_board_repost_count <= 0 && c.reappeared_count <= 0) continue;
    let row = byCompany.get(c.norm_company);
    if (!row) {
      row = {
        company: c.company,
        normCompany: c.norm_company,
        entityKind: kind,
        roleCount: 0,
        sameBoardReposts: 0,
        reappearedCount: 0,
        applicationsCount: 0,
        interviewCount: 0,
        rejectionCount: 0,
      };
      byCompany.set(c.norm_company, row);
    }
    row.roleCount += 1;
    row.sameBoardReposts += c.same_board_repost_count;
    row.reappearedCount += c.reappeared_count;
    row.applicationsCount += c.applications_count;
    row.interviewCount += c.interview_count;
    row.rejectionCount += c.rejection_count;
  }
  const topReposters = [...byCompany.values()]
    .sort(
      (a, b) =>
        b.sameBoardReposts - a.sameBoardReposts ||
        b.reappearedCount - a.reappearedCount ||
        b.roleCount - a.roleCount ||
        a.company.localeCompare(b.company),
    )
    .slice(0, topLimit);

  // 4. Applications -> ghosting
  const appRows = db
    .prepare(
      `SELECT a.gig_key, a.stage, a.submitted_at, a.date_known,
              g.company, g.status, g.outcome_reason, g.reappeared_at
       FROM applications a
       JOIN gigs g ON g.key = a.gig_key`,
    )
    .all() as Array<{
    gig_key: string;
    stage: ApplicationStage;
    submitted_at: string;
    date_known: number;
    company: string | null;
    status: string;
    outcome_reason: string | null;
    reappeared_at: string | null;
  }>;
  const reappliedAt = new Map<string, string[]>();
  for (const h of db
    .prepare(`SELECT gig_key, at FROM application_stage_history WHERE kind = 'stage' AND to_stage = 'applied' AND learned_from <> 'scan'`)
    .all() as Array<{ gig_key: string; at: string }>) {
    const list = reappliedAt.get(h.gig_key) ?? [];
    list.push(h.at);
    reappliedAt.set(h.gig_key, list);
  }

  let platformHarvesterApps = 0;
  const all = emptyCounts();
  const relist = emptyCounts();
  let reapplied = 0;
  const relistUndated = emptyCounts();
  const multiId = emptyCounts();
  const single = emptyCounts();
  const bands: AgeBands = { "0-7": 0, "8-14": 0, "15-30": 0, "over-30": 0, dated: 0, undated: 0 };

  for (const app of appRows) {
    if (isHarvester(app.company)) {
      platformHarvesterApps += 1;
      ensurePlatformEntry(app.company!, "owner_list").appCount += 1;
    }
    const outcome = classifyApplicationOutcome(app.stage, app.status, app.outcome_reason);
    all[outcome] += 1;
    const dated = app.date_known !== 0;

    if (outcome === "silent" || outcome === "expired") {
      const submittedMs = parseMs(app.submitted_at);
      if (dated && submittedMs !== null && Number.isFinite(nowMs)) {
        bands[ageBand(Math.max(0, Math.floor((nowMs - submittedMs) / DAY_MS)))] += 1;
        bands.dated += 1;
      } else {
        bands.undated += 1;
      }
    }

    if (app.reappeared_at !== null && !dated) {
      relistUndated[outcome] += 1;
    } else if (app.reappeared_at !== null && app.reappeared_at > app.submitted_at) {
      relist[outcome] += 1;
      if ((reappliedAt.get(app.gig_key) ?? []).some((at) => at > app.reappeared_at!)) reapplied += 1;
    } else if (gigInMultiIdChain.has(app.gig_key)) {
      multiId[outcome] += 1;
    } else {
      single[outcome] += 1;
    }
  }

  // 5. Pulled applications: the same function /metrics uses, so the numbers agree.
  const pullRows = platformPullRates(
    listGigs({}, { db }),
    listApplicationLedger({ db }),
    reportingHistory(listGigs({}, { db }), listStageHistory({}, { db })),
  );
  const pullApps = pullRows.reduce((s, r) => s + r.applications, 0);
  const pullCount = pullRows.reduce((s, r) => s + r.pulls, 0);

  // 6. Incidents
  const allIncidents = db
    .prepare(`SELECT ${INCIDENT_COLUMNS} FROM scam_incidents ORDER BY occurred_at DESC, created_at DESC, id ASC`)
    .all() as unknown as ScamIncidentRow[];
  const catCounts = new Map<ScamCategory, { count: number; verifiedCount: number }>(
    SCAM_CATEGORIES.map((cat) => [cat, { count: 0, verifiedCount: 0 }]),
  );
  const funnelMap = new Map<string, PlatformFunnelPair>();
  for (const inc of allIncidents) {
    const bucket = catCounts.get(inc.category)!;
    bucket.count += 1;
    if (inc.verified === 1) bucket.verifiedCount += 1;

    if (isHarvester(inc.entity_name)) {
      ensurePlatformEntry(inc.entity_name, "owner_list").incidentCount += 1;
    } else if (inc.category === "platform_harvest") {
      ensurePlatformEntry(inc.entity_name, inc.verified === 1 ? "verified_incident" : "unverified_incident")
        .incidentCount += 1;
    }

    const src = inc.platform_funnel_source?.trim();
    const dst = inc.platform_funnel_target?.trim();
    if (src && dst) {
      const pairKey = `${foldText(src)}->${foldText(dst)}`;
      const pair = funnelMap.get(pairKey) ?? {
        source: src,
        target: dst,
        incidentCount: 0,
        verifiedCount: 0,
        latestOccurredAt: inc.occurred_at,
      };
      pair.incidentCount += 1;
      if (inc.verified === 1) pair.verifiedCount += 1;
      if (inc.occurred_at > pair.latestOccurredAt) pair.latestOccurredAt = inc.occurred_at;
      funnelMap.set(pairKey, pair);
    }
  }

  const byCategory = SCAM_CATEGORIES.map((category) => ({ category, ...catCounts.get(category)! })).sort(
    (a, b) => b.count - a.count || a.category.localeCompare(b.category),
  );

  return {
    generatedAt,
    analyticsOnly: true,
    anonymized: false,
    kpis: {
      totalGigs: gigsRows.length,
      unavailableCount,
      unavailablePct: pct(unavailableCount, gigsRows.length),
      reappearedCount,
      reappearedPct: pct(reappearedCount, gigsRows.length),
      multiIdRoleCount,
      totalRepostChains: allChainRows.length,
      totalScamIncidents: allIncidents.length,
      verifiedScamIncidents: allIncidents.filter((i) => i.verified === 1).length,
      platformHarvesterGigs,
      platformHarvesterApps,
    },
    ghosting: {
      definition: GHOSTING_DEFINITION,
      all: breakdown(all),
      ageBands: bands,
      cohorts: {
        sameIdRelist: { ...breakdown(relist), reapplied },
        sameIdRelistUndated: breakdown(relistUndated),
        multiIdRepost: breakdown(multiId),
        singlePosting: breakdown(single),
      },
    },
    pulls: {
      definition: PULL_DEFINITION,
      applications: pullApps,
      pulls: pullCount,
      pullRatePct: pct(pullCount, pullApps),
      byPlatform: pullRows
        .map((r) => ({
          platform: r.platform,
          applications: r.applications,
          pulls: r.pulls,
          pullRatePct: pct(r.pulls, r.applications),
        }))
        .sort((a, b) => b.applications - a.applications || a.platform.localeCompare(b.platform)),
    },
    topReposters,
    platformHarvesterFunnels: {
      platforms: [...platformStatsMap.values()].sort(
        (a, b) =>
          b.appCount + b.incidentCount + b.gigCount - (a.appCount + a.incidentCount + a.gigCount) ||
          a.platform.localeCompare(b.platform),
      ),
      funnels: [...funnelMap.values()].sort(
        (a, b) => b.incidentCount - a.incidentCount || b.latestOccurredAt.localeCompare(a.latestOccurredAt),
      ),
    },
    scamTaxonomy: {
      byCategory,
      recentIncidents: allIncidents
        .filter((i) => i.verified === 1)
        .slice(0, 25)
        .map(mapIncidentRow),
    },
    topChains: allChainRows.slice(0, 20).map((r) => mapChainRow(r)),
  };
}

const ENTITY_KIND_LABELS: Record<EntityKind, string> = {
  employer: "Employer",
  staffing_agency: "Staffing Agency",
  aggregator: "Aggregator",
  platform_harvester: "Platform Harvester",
};

const SCAM_CATEGORY_LABELS: Record<ScamCategory, string> = {
  platform_harvest: "Platform Harvest / Talent-Pool Trap",
  ghost_repost_loop: "Ghost Repost Loop",
  impersonation: "Recruiter / Brand Impersonation",
  fabricated_company: "Fabricated Company",
  pay_to_play: "Pay-to-Play / Fee Gate",
  confidential_mode_phish: "Confidential-Mode Phish",
  agency_blast_ring: "Agency Blast Ring",
  unnamed_mandate_blast: "Unnamed Mandate Blast",
  aggregator_mislabel: "Aggregator Mislabel",
};

/**
 * The report with every company, platform and role name replaced by a
 * stable label ("Platform Harvester #1"), and no free text: incidents are
 * exported as category counts only (no summaries, excerpts, URLs, domains
 * or gig keys), chains without titles, notes or members. Used for both the
 * JSON and the Markdown export.
 */
export function anonymizeReport(report: MarketForensicsReport): MarketForensicsReport {
  const labels = new Map<string, string>();
  const counters: Record<EntityKind, number> = { employer: 0, staffing_agency: 0, aggregator: 0, platform_harvester: 0 };
  const label = (name: string, kind: EntityKind): string => {
    const key = canonicalCompanyKey(name) || foldText(name).trim() || name;
    const existing = labels.get(key);
    if (existing) return existing;
    counters[kind] += 1;
    const out = `${ENTITY_KIND_LABELS[kind]} #${counters[kind]}`;
    labels.set(key, out);
    return out;
  };

  return {
    ...report,
    anonymized: true,
    topReposters: report.topReposters.map((r) => {
      const name = label(r.company, r.entityKind);
      return { ...r, company: name, normCompany: name };
    }),
    platformHarvesterFunnels: {
      platforms: report.platformHarvesterFunnels.platforms.map((p) => {
        const name = label(p.platform, "platform_harvester");
        return { ...p, platform: name, normCompany: name };
      }),
      funnels: report.platformHarvesterFunnels.funnels.map((f) => ({
        ...f,
        source: label(f.source, "platform_harvester"),
        target: label(f.target, "platform_harvester"),
      })),
    },
    scamTaxonomy: { byCategory: report.scamTaxonomy.byCategory, recentIncidents: [] },
    topChains: report.topChains.map((c, i) => {
      const name = label(c.company, c.entityKind);
      const role = `Role #${i + 1}`;
      return {
        ...c,
        chainKey: `${name}|${role}`,
        company: name,
        normCompany: name,
        title: role,
        normTitle: role,
        notes: null,
        members: undefined,
      };
    }),
  };
}

function nOf(part: number, total: number): string {
  return `${part} of ${total} (${pct(part, total)}%)`;
}

/**
 * Markdown snapshot of the report. With `{ anonymize: true }` it renders
 * anonymizeReport(): labels instead of names, incident category counts
 * only. Every percentage is printed with its numerator and denominator.
 */
export function toMarkdownReport(
  input: MarketForensicsReport,
  opts: { anonymize?: boolean } = {},
): string {
  const report = opts.anonymize === true && !input.anonymized ? anonymizeReport(input) : input;
  const anonymize = report.anonymized;
  const k = report.kpis;
  const g = report.ghosting;

  const lines: string[] = [];
  lines.push("# GigRadar Market Forensics Snapshot");
  lines.push("");
  lines.push(
    `> Generated: ${report.generatedAt} | Mode: Analytics-Only (Non-Blocking) | Scope: ${anonymize ? "Anonymized Export (category counts only)" : "Named Export"}`,
  );
  lines.push("");

  lines.push("## Ghosting");
  lines.push("");
  lines.push(`_${g.definition}_`);
  lines.push("");
  lines.push(`**No response: ${nOf(g.all.noResponse, g.all.total)} applications.**`);
  lines.push("");
  lines.push("| Outcome | Applications | Share of all |");
  lines.push("| --- | ---: | ---: |");
  lines.push(`| No reply, listing still up (silent) | ${g.all.silent} | ${nOf(g.all.silent, g.all.total)} |`);
  lines.push(`| No reply, listing pulled (expired) | ${g.all.expired} | ${nOf(g.all.expired, g.all.total)} |`);
  lines.push(`| Rejected | ${g.all.rejected} | ${nOf(g.all.rejected, g.all.total)} |`);
  lines.push(`| Positive reply | ${g.all.positive} | ${nOf(g.all.positive, g.all.total)} |`);
  lines.push(`| Withdrawn (not ghosting, not a reply) | ${g.all.withdrawn} | ${nOf(g.all.withdrawn, g.all.total)} |`);
  lines.push("");
  lines.push(
    `Age of no-response applications (days since sent; ${g.ageBands.undated} with an unknown send date left out):`,
  );
  lines.push("");
  lines.push("| Age | No response |");
  lines.push("| --- | ---: |");
  for (const band of ["0-7", "8-14", "15-30", "over-30"] as const) {
    lines.push(`| ${band} days | ${nOf(g.ageBands[band], g.ageBands.dated)} |`);
  }
  lines.push("");

  lines.push("### Cohorts by listing pattern (disjoint; totals add up to all applications)");
  lines.push("");
  lines.push("| Cohort | N | No response | Silent | Expired | Rejected | Positive | Withdrawn |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  const cohorts: Array<[string, OutcomeBreakdown]> = [
    ["Applied, then pulled and back under the same id", g.cohorts.sameIdRelist],
    ["Same id back, application date unknown", g.cohorts.sameIdRelistUndated],
    ["Role under 2+ listing ids on one board", g.cohorts.multiIdRepost],
    ["Single posting", g.cohorts.singlePosting],
  ];
  for (const [name, c] of cohorts) {
    lines.push(
      `| ${name} | ${c.total} | ${nOf(c.noResponse, c.total)} | ${c.silent} | ${c.expired} | ${c.rejected} | ${c.positive} | ${c.withdrawn} |`,
    );
  }
  lines.push("");
  lines.push(
    `Re-applied after the same-id relist: ${nOf(g.cohorts.sameIdRelist.reapplied, g.cohorts.sameIdRelist.total)}.`,
  );
  lines.push("");

  lines.push("## Listings and pulls");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Tracked listings | ${k.totalGigs} |`);
  lines.push(`| Listings pulled now | ${nOf(k.unavailableCount, k.totalGigs)} |`);
  lines.push(`| Listings pulled and back under the same id | ${nOf(k.reappearedCount, k.totalGigs)} |`);
  lines.push(`| Roles under 2+ listing ids on one board | ${k.multiIdRoleCount} (of ${k.totalRepostChains} tracked chains) |`);
  lines.push(`| Applications pulled by the employer | ${nOf(report.pulls.pulls, report.pulls.applications)} |`);
  lines.push(`| Owner-listed harvester listings / applications | ${k.platformHarvesterGigs} / ${k.platformHarvesterApps} |`);
  lines.push(`| Incidents logged (verified) | ${k.totalScamIncidents} (${k.verifiedScamIncidents}) |`);
  lines.push("");
  lines.push(`_Pulled: ${report.pulls.definition}_`);
  lines.push("");

  lines.push("## Top repeat-reposting companies (staffing agencies excluded)");
  lines.push("");
  if (report.topReposters.length === 0) {
    lines.push("_No repeat-reposting chains detected yet._");
  } else {
    lines.push("| Company | Kind | Roles | Same-board reposts | Same-id relists | Apps | Interviews |");
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const r of report.topReposters) {
      lines.push(
        `| ${r.company} | ${ENTITY_KIND_LABELS[r.entityKind]} | ${r.roleCount} | ${r.sameBoardReposts} | ${r.reappearedCount} | ${r.applicationsCount} | ${r.interviewCount} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Platform harvesters and talent-pool funnels");
  lines.push("");
  const platforms = report.platformHarvesterFunnels.platforms;
  if (platforms.length === 0) {
    lines.push("_No platform-harvester activity recorded (the list is the owner's, in config)._");
  } else {
    lines.push("| Platform | Basis | Gigs | Apps | Chains | Same-id relists | Incidents |");
    lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const p of platforms) {
      const basis = p.basis === "owner_list" ? "owner's list" : p.verified ? "verified incident" : "unverified";
      lines.push(
        `| ${p.platform} | ${basis} | ${p.gigCount} | ${p.appCount} | ${p.chainCount} | ${p.reappearedCount} | ${p.incidentCount} |`,
      );
    }
  }
  lines.push("");
  if (report.platformHarvesterFunnels.funnels.length > 0) {
    lines.push("| Funnel | Incidents | Verified |");
    lines.push("| --- | ---: | ---: |");
    for (const f of report.platformHarvesterFunnels.funnels) {
      lines.push(`| ${f.source} -> ${f.target} | ${f.incidentCount} | ${f.verifiedCount} |`);
    }
    lines.push("");
  }

  lines.push("## Incident taxonomy");
  lines.push("");
  lines.push("| Category | Total | Verified |");
  lines.push("| --- | ---: | ---: |");
  for (const c of report.scamTaxonomy.byCategory) {
    if (c.count === 0) continue;
    lines.push(`| ${SCAM_CATEGORY_LABELS[c.category]} (\`${c.category}\`) | ${c.count} | ${c.verifiedCount} |`);
  }
  if (report.scamTaxonomy.byCategory.every((c) => c.count === 0)) {
    lines.push("| _No incidents logged yet_ | 0 | 0 |");
  }
  lines.push("");

  if (!anonymize && report.scamTaxonomy.recentIncidents.length > 0) {
    lines.push("### Verified incidents (each with a stored evidence reference)");
    lines.push("");
    for (const inc of report.scamTaxonomy.recentIncidents) {
      const funnel =
        inc.platformFunnelSource && inc.platformFunnelTarget
          ? ` [${inc.platformFunnelSource} -> ${inc.platformFunnelTarget}]`
          : "";
      const domain = inc.senderDomain ? ` (domain: \`${inc.senderDomain}\`)` : "";
      lines.push(
        `- **${inc.occurredAt.slice(0, 10)}** | \`${inc.category}\` | **${inc.entityName}**${funnel}${domain}: ${inc.summary}`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}
