// Market Forensics (analytics-only cross-ID repost chain tracker, platform-harvester
// trap analytics, scam/fraud incident ledger, and Freefall export).
//
// CRITICAL PRODUCT INVARIANT:
// This module is STRICTLY ANALYTICS-ONLY (`analytics_only = 1`). It must NEVER
// gate, block, or reject re-applying in check_submit, apply-loop.ts, or queue.ts.
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { MARKET_FORENSICS_SCHEMA_SQL } from "./schema.js";
import { foldText, keyTokens } from "./text-key.js";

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

const PLATFORM_HARVESTER_PATTERNS = [
  "micro1",
  "begun",
  "ethos",
  "mercor",
  "jobgether",
  "crewlia",
  "alignerr",
  "mindrift",
  "outlier",
  "crossing hurdles",
  "turing",
  "toptal",
  "braintrust",
  "scale ai",
  "dataannotation",
  "data annotation",
] as const;

const AGGREGATOR_PATTERNS = [
  "ladders",
  "theladders",
  "the ladders",
  "fractionaljobs",
  "fractional jobs",
  "fractionus",
  "gofractional",
  "go fractional",
  "indeed",
  "ziprecruiter",
  "talent.com",
] as const;

const STAFFING_AGENCY_PATTERNS = [
  "cybercoders",
  "futuretech",
  "future tech",
  "harnham",
  "jobot",
  "eliassen",
  "robert half",
  "korn ferry",
  "xoriant",
  "randstad",
  "insight global",
  "tek systems",
  "teksystems",
  "acceler8",
  "method recruitment",
  "hireventra",
] as const;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePatternRegexes(patterns: readonly string[]): RegExp[] {
  return patterns.map((p) => {
    const escaped = escapeRegex(p).replace(/\s+/g, "[\\s._-]+");
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
  });
}

const HARVESTER_REGEXES = compilePatternRegexes(PLATFORM_HARVESTER_PATTERNS);
const AGGREGATOR_REGEXES = compilePatternRegexes(AGGREGATOR_PATTERNS);
const STAFFING_REGEXES = compilePatternRegexes(STAFFING_AGENCY_PATTERNS);

/**
 * Classifies a company/entity string into one of the four Market Forensics
 * entity kinds. Precedence: platform_harvester -> aggregator -> staffing_agency -> employer.
 */
export function classifyEntityKind(company: string | null | undefined): EntityKind {
  if (!company) return "employer";
  const folded = foldText(company).trim();
  if (!folded) return "employer";
  if (HARVESTER_REGEXES.some((re) => re.test(folded))) return "platform_harvester";
  if (AGGREGATOR_REGEXES.some((re) => re.test(folded))) return "aggregator";
  if (STAFFING_REGEXES.some((re) => re.test(folded))) return "staffing_agency";
  return "employer";
}

const LEGAL_SUFFIXES = new Set([
  "inc",
  "incorporated",
  "llc",
  "llp",
  "lp",
  "corp",
  "corporation",
  "ltd",
  "limited",
  "plc",
  "pty",
  "gmbh",
  "co",
  "company",
]);

const COMPANY_BRACKET_NOISE =
  /^(yc\b|y combinator\b|formerly\b|fka\b|f\.k\.a\b|aka\b|a\.k\.a\b|previously\b|now part of\b|part of\b|acquired\b|nasdaq\b|nyse\b|we are hiring\b|we're hiring\b|hiring\b)/i;

const TITLE_ARRANGEMENT_WORDS = new Set([
  "remote",
  "remotely",
  "wfh",
  "hybrid",
  "onsite",
  "on-site",
  "contract",
  "fulltime",
  "parttime",
]);

const TITLE_REGION_WORDS = new Set([
  "us",
  "usa",
  "uk",
  "eu",
  "emea",
  "apac",
  "latam",
  "amer",
  "americas",
  "canada",
  "europe",
  "asia",
  "worldwide",
  "global",
  "anywhere",
  "international",
]);

const TITLE_FILLER_WORDS = new Set([
  "or",
  "and",
  "in",
  "only",
  "based",
  "within",
  "the",
  "fully",
  "100",
  "first",
  "friendly",
]);

const TITLE_ABBREVIATIONS: Record<string, string> = {
  sr: "senior",
  snr: "senior",
  jr: "junior",
  jnr: "junior",
};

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

export function normalizeCompany(company: string | null | undefined): string {
  if (!company) return "";
  const folded = foldText(company)
    .replace(/&/g, " and ")
    .replace(/\(([^)]*)\)|\[([^\]]*)\]|\{([^}]*)\}/g, (_m, a?: string, b?: string, c?: string) => {
      const inner = (a ?? b ?? c ?? "").trim();
      return COMPANY_BRACKET_NOISE.test(inner) ? " " : ` ${inner} `;
    });
  let tokens = keyTokens(folded);
  if (tokens.length > 1 && tokens[0] === "the") tokens = tokens.slice(1);
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1]!.replace(/\./g, ""))) {
    tokens = tokens.slice(0, -1);
  }
  if (tokens.length > 1 && tokens[tokens.length - 1] === "and") {
    tokens = tokens.slice(0, -1);
  }
  return tokens.join(" ").trim();
}

export function normalizeTitle(title: string | null | undefined): string {
  if (!title) return "";
  const folded = foldText(title)
    .replace(/&/g, " and ")
    .replace(/\bfull[\s-]?time\b/g, "fulltime")
    .replace(/\bpart[\s-]?time\b/g, "parttime")
    .replace(/\bon[\s-]?site\b/g, "onsite")
    .replace(/\bwork(?:ing)? from home\b/g, "wfh")
    .replace(/\bunited states(?: of america)?\b/g, "us")
    .replace(/\bunited kingdom\b/g, "uk");

  const segments = folded
    .split(/[()[\]{}]|\s+-\s+|\s*[–—|]\s*|\s*,\s*|\s+@\s+|\s+\/\s+/)
    .map((seg) =>
      keyTokens(seg).map((w) => TITLE_ABBREVIATIONS[w.replace(/\./g, "")] ?? w),
    )
    .filter((seg) => seg.length > 0);

  const kept: string[][] = [];
  let prevWasArrangement = false;
  for (const seg of segments) {
    const plainWords = seg.map((w) => w.replace(/\./g, ""));
    const isArrangement =
      plainWords.some((w) => TITLE_ARRANGEMENT_WORDS.has(w)) &&
      plainWords.every(
        (w) =>
          TITLE_ARRANGEMENT_WORDS.has(w) ||
          TITLE_REGION_WORDS.has(w) ||
          TITLE_FILLER_WORDS.has(w),
      );
    const isRegionAfterArrangement: boolean =
      !isArrangement &&
      prevWasArrangement &&
      plainWords.some((w) => TITLE_REGION_WORDS.has(w)) &&
      plainWords.every((w) => TITLE_REGION_WORDS.has(w) || TITLE_FILLER_WORDS.has(w));
    if (!isArrangement && !isRegionAfterArrangement) {
      kept.push(seg);
    }
    prevWasArrangement = isArrangement || (prevWasArrangement && isRegionAfterArrangement);
  }

  let tokens = (kept.length > 0 ? kept : segments).flat();
  let runStart = tokens.length;
  while (runStart > 1) {
    const w = tokens[runStart - 1]!.replace(/\./g, "");
    if (!TITLE_ARRANGEMENT_WORDS.has(w) && !TITLE_REGION_WORDS.has(w)) break;
    runStart -= 1;
  }
  const markerIdx = tokens.findIndex(
    (w, i) => i >= runStart && TITLE_ARRANGEMENT_WORDS.has(w.replace(/\./g, "")),
  );
  if (markerIdx > 0) {
    tokens = tokens.slice(0, markerIdx);
  }
  return tokens.join(" ").trim();
}

export function isNoiseCompany(company: string | null | undefined): boolean {
  if (!company) return true;
  const raw = foldText(company).trim();
  if (!raw) return true;
  if (raw.includes("ladders premium locked") || raw.includes("premium locked")) return true;
  const norm = normalizeCompany(company);
  if (!norm) return true;
  return NOISE_COMPANIES.has(norm) || NOISE_COMPANIES.has(raw);
}

export function isPlaceholderTitle(title: string | null | undefined): boolean {
  if (!title) return true;
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_TITLE_PATTERNS.some((re) => re.test(trimmed))) return true;
  const norm = normalizeTitle(trimmed);
  return norm.length === 0;
}

export function repostChainKey(
  company: string | null | undefined,
  title: string | null | undefined,
): { chainKey: string; normCompany: string; normTitle: string } | null {
  if (isNoiseCompany(company) || isPlaceholderTitle(title)) return null;
  const normCompany = normalizeCompany(company);
  const normTitle = normalizeTitle(title);
  if (!normCompany || !normTitle) return null;
  return {
    chainKey: `${normCompany}::${normTitle}`,
    normCompany,
    normTitle,
  };
}

const PERSONAL_INCIDENT_COLUMNS = ["sender_name", "sender_email"] as const;

const EMAIL_RE = /[a-z0-9._%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi;

/** Replaces the local part of every email address with `[redacted]`, keeping the domain. */
export function redactEmails(text: string): string {
  return text.replace(EMAIL_RE, (_m, domain: string) => `[redacted]@${domain.toLowerCase()}`);
}

export function ensureMarketForensicsSchema(db: DatabaseSync): void {
  db.exec(MARKET_FORENSICS_SCHEMA_SQL);
  // A store created before scam_incidents stopped holding people still has
  // the sender name/address columns: drop them, and redact any address left
  // in the free text.
  const cols = (db.prepare(`PRAGMA table_info(scam_incidents)`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );
  const stale = PERSONAL_INCIDENT_COLUMNS.filter((c) => cols.includes(c));
  if (stale.length === 0) return;
  withTransaction(db, () => {
    for (const col of stale) db.exec(`ALTER TABLE scam_incidents DROP COLUMN ${col}`);
    const rows = db
      .prepare(
        `SELECT id, entity_name, summary, evidence_excerpt FROM scam_incidents
         WHERE entity_name LIKE '%@%' OR summary LIKE '%@%' OR evidence_excerpt LIKE '%@%'`,
      )
      .all() as Array<{ id: string; entity_name: string; summary: string; evidence_excerpt: string | null }>;
    const update = db.prepare(
      `UPDATE scam_incidents SET entity_name = ?, summary = ?, evidence_excerpt = ? WHERE id = ?`,
    );
    for (const r of rows) {
      update.run(
        incidentSubject(r.entity_name),
        redactEmails(r.summary),
        r.evidence_excerpt === null ? null : redactEmails(r.evidence_excerpt),
        r.id,
      );
    }
  });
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
  listingCount: number;
  distinctUrlCount: number;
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
  minDistinctUrls?: number;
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

export interface StoredScamIncident {
  id: string;
  occurredAt: string;
  category: ScamCategory;
  /** The company, platform or sender domain the incident is about; never a person. */
  entityName: string;
  senderDomain: string | null;
  platformFunnelSource: string | null;
  platformFunnelTarget: string | null;
  gigKey: string | null;
  url: string | null;
  summary: string;
  evidenceExcerpt: string | null;
  sourceChannel: ScamSourceChannel;
  verified: boolean;
  createdAt: string;
}

export interface RecordScamIncidentInput {
  id?: string;
  occurredAt?: string;
  category: ScamCategory;
  /** A company, platform or domain. An email address here is reduced to its domain. */
  entityName: string;
  /** Used only to derive `senderDomain`; the address itself is never stored. */
  senderEmail?: string | null;
  senderDomain?: string | null;
  platformFunnelSource?: string | null;
  platformFunnelTarget?: string | null;
  gigKey?: string | null;
  url?: string | null;
  summary: string;
  evidenceExcerpt?: string | null;
  sourceChannel?: ScamSourceChannel;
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
  unavailableCount: number;
  unavailablePct: number;
  reappearedCount: number;
  reappearedPct: number;
  multiUrlRoleCount: number;
  totalRepostChains: number;
  totalScamIncidents: number;
  /** Listings/apps of entities labeled platform_harvester, with or without evidence. */
  platformHarvesterGigs: number;
  platformHarvesterApps: number;
  /** The subset of the above whose label is backed by stored evidence. */
  verifiedPlatformHarvesterGigs: number;
  verifiedPlatformHarvesterApps: number;
}

/**
 * How an entity's kind was established. `verified`: a stored evidence
 * reference backs the label. `unverified`: only the hard-coded name list says
 * so. `none`: a plain employer, nothing to back.
 */
export type EntityLabelStatus = "verified" | "unverified" | "none";

export interface EntityLabel {
  entityKind: EntityKind;
  labelStatus: EntityLabelStatus;
  /** Evidence references (`msg:`, `url:`, `chain:`) backing a verified label. */
  labelEvidenceRefs: string[];
}

export interface TopReposterRow extends EntityLabel {
  company: string;
  normCompany: string;
  /** The repost chains this row aggregates: its evidence in a named export. */
  chainKeys: string[];
  roleCount: number;
  extraDuplicateUrls: number;
  totalDistinctUrls: number;
  reappearedCount: number;
  applicationsCount: number;
  interviewCount: number;
  rejectionCount: number;
}

/**
 * Outcome of one application. Every application without a reply is ghosting,
 * from the moment it has no reply: `applied_no_reply` (still applied/viewed)
 * and `expired` (the listing was pulled without a reply) together make
 * `noResponse`. `withdrawn` is neither ghosting nor a reply.
 */
export type ApplicationOutcome = "applied_no_reply" | "expired" | "rejected" | "advanced" | "withdrawn";

/** Counts over one set of applications; every percentage is over `total`. */
export interface GhostingCohortStats {
  /** What the percentages divide by, stated for the export. */
  denominator: string;
  total: number;
  /** appliedNoReply + expired: the ghosting count. */
  noResponse: number;
  appliedNoReply: number;
  expired: number;
  rejected: number;
  advanced: number;
  withdrawn: number;
  noResponsePct: number;
  appliedNoReplyPct: number;
  expiredPct: number;
  rejectedPct: number;
  advancedPct: number;
  withdrawnPct: number;
}

export const GHOSTING_AGE_BANDS = ["0-7", "8-14", "15-30", "over 30", "unknown"] as const;
export type GhostingAgeBand = (typeof GHOSTING_AGE_BANDS)[number];

export interface GhostingAgeBandStats extends GhostingCohortStats {
  /** Days since the application was submitted. */
  band: GhostingAgeBand;
}

/**
 * The ghosting headline: no response / all applications. The age bands are a
 * breakdown of the same applications, never a filter on the headline; they
 * add up to `total`.
 */
export interface GhostingHeadline extends GhostingCohortStats {
  byAgeBand: GhostingAgeBandStats[];
}

/**
 * Non-overlapping cohorts by how the listing behaved, so their totals add up
 * to the application count. Precedence: the same listing id came back
 * (`sameIdReappeared`), else the role was posted under several ids
 * (`multiIdReposted`), else `singlePosting`.
 */
export interface GhostingComparison {
  sameIdReappeared: GhostingCohortStats;
  multiIdReposted: GhostingCohortStats;
  singlePosting: GhostingCohortStats;
}

export interface PlatformHarvesterEntry extends EntityLabel {
  platform: string;
  normCompany: string;
  gigCount: number;
  appCount: number;
  incidentCount: number;
  chainCount: number;
  reappearedCount: number;
}

export interface PlatformFunnelPair {
  source: string;
  target: string;
  /** The incidents that show this funnel: its evidence in a named export. */
  incidentIds: string[];
  incidentCount: number;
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
  recentIncidents: StoredScamIncident[];
}

export interface MarketForensicsReport {
  generatedAt: string;
  analyticsOnly: true;
  kpis: ForensicsKpis;
  topReposters: TopReposterRow[];
  ghosting: GhostingHeadline;
  ghostingComparison: GhostingComparison;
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

const ADVANCED_STAGES = new Set(["assessment", "screen", "proposed", "interview", "offer"]);
const INTERVIEW_STAGES = new Set(["screen", "proposed", "interview", "offer"]);
const RESPONSE_STAGES = new Set([
  "assessment",
  "screen",
  "proposed",
  "interview",
  "offer",
  "rejected",
]);

export function classifyApplicationOutcome(
  stage: string | null | undefined,
  gigStatus: string | null | undefined,
  outcomeReason: string | null | undefined,
): ApplicationOutcome {
  if (stage && ADVANCED_STAGES.has(stage)) return "advanced";
  if (gigStatus === "interview") return "advanced";
  if (stage === "rejected" || outcomeReason === "rejected") return "rejected";
  if (stage === "withdrawn") return "withdrawn";
  if (stage === "expired") return "expired";
  return "applied_no_reply";
}

interface RawMember {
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
  gigStatus: string | null;
  outcomeReason: string | null;
  hasInboundReply: boolean;
  isManualPreserved: boolean;
}

interface GroupAccumulator {
  chainKey: string;
  company: string;
  normCompany: string;
  title: string;
  normTitle: string;
  membersByUrl: Map<string, RawMember>;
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

  // Fallback for single-URL chains that went unavailable and reappeared.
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

/**
 * Scans `gigs` + `applications` (plus `gig_aliases` and historical `apply_queue`
 * duplicate evictions), groups by `(norm_company, norm_title)`, and upserts
 * `repost_chains` and `repost_chain_members`.
 *
 * Strictly analytics-only (`analytics_only = 1`). Preserves existing `notes` and
 * manual/email-imported members (`gig_key IS NULL`).
 */
export function rebuildRepostChains(
  opts?: DbOption & { now?: string },
): RebuildRepostChainsResult {
  const db = dbOf(opts);
  const nowIso = opts?.now ?? new Date().toISOString();

  return withTransaction(db, () => {
    const existingChainRows = db
      .prepare(`SELECT chain_key, company, norm_company, title, norm_title, notes FROM repost_chains`)
      .all() as Array<{
      chain_key: string;
      company: string;
      norm_company: string;
      title: string;
      norm_title: string;
      notes: string | null;
    }>;

    const existingNotes = new Map<string, string | null>();
    const existingChainMeta = new Map<
      string,
      { company: string; normCompany: string; title: string; normTitle: string }
    >();
    for (const row of existingChainRows) {
      existingNotes.set(row.chain_key, row.notes);
      existingChainMeta.set(row.chain_key, {
        company: row.company,
        normCompany: row.norm_company,
        title: row.title,
        normTitle: row.norm_title,
      });
    }

    // Preserve manual / email-imported members (gig_key IS NULL)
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

    const groups = new Map<string, GroupAccumulator>();

    for (const m of manualMembers) {
      const meta = existingChainMeta.get(m.chain_key);
      if (!meta) continue;
      let acc = groups.get(m.chain_key);
      if (!acc) {
        acc = {
          chainKey: m.chain_key,
          company: meta.company,
          normCompany: meta.normCompany,
          title: meta.title,
          normTitle: meta.normTitle,
          membersByUrl: new Map(),
          hasManualMember: true,
        };
        groups.set(m.chain_key, acc);
      } else {
        acc.hasManualMember = true;
      }
      const trimmedUrl = m.url.trim();
      acc.membersByUrl.set(trimmedUrl, {
        gigKey: null,
        sourceId: m.source_id,
        externalId: m.external_id,
        url: trimmedUrl,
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

    // Collect historical duplicate evictions observed in apply_queue (purely read-only observation)
    const evictedByGigKey = new Map<string, string>();
    try {
      const queueRows = db
        .prepare(
          `SELECT gig_key, last_status, duplicate_of
           FROM apply_queue
           WHERE duplicate_of IS NOT NULL OR last_status = 'duplicate'`,
        )
        .all() as Array<{ gig_key: string; last_status: string | null; duplicate_of: number | null }>;
      for (const q of queueRows) {
        evictedByGigKey.set(q.gig_key, "apply_queue_duplicate");
      }
    } catch {
      // apply_queue might not exist in minimal unit-test schemas
    }

    // Collect merged aliases per gig_key
    const aliasesByGigKey = new Map<
      string,
      Array<{ sourceId: string; externalId: string; url: string }>
    >();
    try {
      const aliasRows = db
        .prepare(`SELECT gig_key, source_id, external_id, url FROM gig_aliases`)
        .all() as Array<{ gig_key: string; source_id: string; external_id: string; url: string }>;
      for (const a of aliasRows) {
        const list = aliasesByGigKey.get(a.gig_key) ?? [];
        list.push({ sourceId: a.source_id, externalId: a.external_id, url: a.url });
        aliasesByGigKey.set(a.gig_key, list);
      }
    } catch {
      // gig_aliases optional in minimal test DBs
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

    let skippedNoiseCount = 0;

    for (const g of gigRows) {
      const keyInfo = repostChainKey(g.company, g.title);
      if (!keyInfo) {
        skippedNoiseCount += 1;
        continue;
      }

      let acc = groups.get(keyInfo.chainKey);
      if (!acc) {
        acc = {
          chainKey: keyInfo.chainKey,
          company: g.company!.trim(),
          normCompany: keyInfo.normCompany,
          title: g.title.trim(),
          normTitle: keyInfo.normTitle,
          membersByUrl: new Map(),
          hasManualMember: false,
        };
        groups.set(keyInfo.chainKey, acc);
      }

      const trimmedUrl = g.url.trim();
      const existing = acc.membersByUrl.get(trimmedUrl);
      const member: RawMember = {
        gigKey: g.key,
        sourceId: g.source_id,
        externalId: g.external_id,
        url: trimmedUrl,
        title: g.title.trim(),
        firstSeenAt: existing && existing.firstSeenAt < g.first_seen ? existing.firstSeenAt : g.first_seen,
        lastSeenAt:
          existing?.lastSeenAt && existing.lastSeenAt > g.last_seen
            ? existing.lastSeenAt
            : g.last_seen,
        unavailableSince: g.unavailable_since ?? existing?.unavailableSince ?? null,
        reappearedAt: g.reappeared_at ?? existing?.reappearedAt ?? null,
        appliedAt: g.applied_at ?? existing?.appliedAt ?? null,
        applicationStage: g.application_stage ?? existing?.applicationStage ?? null,
        evictedReason: evictedByGigKey.get(g.key) ?? existing?.evictedReason ?? null,
        gigStatus: g.status,
        outcomeReason: g.outcome_reason,
        hasInboundReply: Boolean(g.last_inbound_message_at) || Boolean(existing?.hasInboundReply),
        isManualPreserved: false,
      };
      acc.membersByUrl.set(trimmedUrl, member);

      // Include distinct merged alias URLs for this gig
      const aliases = aliasesByGigKey.get(g.key);
      if (aliases) {
        for (const alias of aliases) {
          const aliasUrl = alias.url.trim();
          if (!aliasUrl || acc.membersByUrl.has(aliasUrl)) continue;
          acc.membersByUrl.set(aliasUrl, {
            gigKey: g.key,
            sourceId: alias.sourceId,
            externalId: alias.externalId,
            url: aliasUrl,
            title: g.title.trim(),
            firstSeenAt: g.first_seen,
            lastSeenAt: g.last_seen,
            unavailableSince: null,
            reappearedAt: null,
            appliedAt: null,
            applicationStage: null,
            evictedReason: "merged_alias",
            gigStatus: null,
            outcomeReason: null,
            hasInboundReply: false,
            isManualPreserved: false,
          });
        }
      }
    }

    const upsertChainStmt = db.prepare(`
      INSERT INTO repost_chains (
        chain_key, company, norm_company, title, norm_title, entity_kind,
        listing_count, distinct_url_count, reappeared_count, unavailable_count,
        applications_count, response_count, interview_count, rejection_count,
        evicted_duplicate_count, first_seen_at, last_seen_at, days_span,
        avg_days_between_reposts, analytics_only, notes, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, 1, ?, ?
      )
      ON CONFLICT(chain_key) DO UPDATE SET
        company = excluded.company,
        norm_company = excluded.norm_company,
        title = excluded.title,
        norm_title = excluded.norm_title,
        entity_kind = excluded.entity_kind,
        listing_count = excluded.listing_count,
        distinct_url_count = excluded.distinct_url_count,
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
        gig_key = COALESCE(excluded.gig_key, repost_chain_members.gig_key),
        source_id = excluded.source_id,
        external_id = COALESCE(excluded.external_id, repost_chain_members.external_id),
        title = excluded.title,
        first_seen_at = CASE
          WHEN excluded.first_seen_at < repost_chain_members.first_seen_at THEN excluded.first_seen_at
          ELSE repost_chain_members.first_seen_at
        END,
        last_seen_at = COALESCE(excluded.last_seen_at, repost_chain_members.last_seen_at),
        unavailable_since = COALESCE(excluded.unavailable_since, repost_chain_members.unavailable_since),
        reappeared_at = COALESCE(excluded.reappeared_at, repost_chain_members.reappeared_at),
        applied_at = COALESCE(excluded.applied_at, repost_chain_members.applied_at),
        application_stage = COALESCE(excluded.application_stage, repost_chain_members.application_stage),
        evicted_reason = COALESCE(excluded.evicted_reason, repost_chain_members.evicted_reason)
    `);

    const qualifyingChainKeys = new Set<string>();
    let chainsUpserted = 0;
    let membersUpserted = 0;

    for (const acc of groups.values()) {
      const members = [...acc.membersByUrl.values()];
      if (members.length === 0) continue;

      const entityKind = classifyEntityKind(acc.company);
      const distinctUrlCount = members.length;
      const reappearedCount = members.filter((m) => m.reappearedAt !== null).length;
      const unavailableCount = members.filter((m) => m.unavailableSince !== null).length;

      const qualifies =
        distinctUrlCount >= 2 ||
        reappearedCount >= 1 ||
        entityKind === "platform_harvester" ||
        acc.hasManualMember;

      if (!qualifies) continue;

      qualifyingChainKeys.add(acc.chainKey);

      const applicationsCount = members.filter((m) => m.appliedAt !== null).length;
      const responseCount = members.filter(
        (m) =>
          m.appliedAt !== null &&
          ((m.applicationStage !== null && RESPONSE_STAGES.has(m.applicationStage)) ||
            m.gigStatus === "interview" ||
            m.outcomeReason === "rejected" ||
            m.hasInboundReply),
      ).length;
      const interviewCount = members.filter(
        (m) =>
          m.appliedAt !== null &&
          ((m.applicationStage !== null && INTERVIEW_STAGES.has(m.applicationStage)) ||
            m.gigStatus === "interview"),
      ).length;
      const rejectionCount = members.filter(
        (m) =>
          m.appliedAt !== null &&
          (m.applicationStage === "rejected" || m.outcomeReason === "rejected"),
      ).length;
      const evictedDuplicateCount = members.filter(
        (m) => m.evictedReason !== null && m.evictedReason.length > 0,
      ).length;

      const firstSeenCandidates = members.map((m) => m.firstSeenAt).sort();
      const lastSeenCandidates = members.map((m) => m.lastSeenAt ?? m.firstSeenAt).sort();
      const firstSeenAt = firstSeenCandidates[0] ?? nowIso;
      const lastSeenAt = lastSeenCandidates[lastSeenCandidates.length - 1] ?? firstSeenAt;

      const firstMs = parseMs(firstSeenAt);
      const lastMs = parseMs(lastSeenAt);
      const daysSpan =
        firstMs !== null && lastMs !== null && lastMs >= firstMs
          ? Math.floor((lastMs - firstMs) / 86_400_000)
          : 0;
      const avgDaysBetweenReposts = computeAvgDaysBetweenReposts(members);

      upsertChainStmt.run(
        acc.chainKey,
        acc.company,
        acc.normCompany,
        acc.title,
        acc.normTitle,
        entityKind,
        members.length,
        distinctUrlCount,
        reappearedCount,
        unavailableCount,
        applicationsCount,
        responseCount,
        interviewCount,
        rejectionCount,
        evictedDuplicateCount,
        firstSeenAt,
        lastSeenAt,
        daysSpan,
        avgDaysBetweenReposts,
        existingNotes.get(acc.chainKey) ?? null,
        nowIso,
      );
      chainsUpserted += 1;

      const activeGigUrls = new Set<string>();
      for (const m of members) {
        if (m.isManualPreserved) continue;
        activeGigUrls.add(m.url);
        upsertMemberStmt.run(
          acc.chainKey,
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

      // Prune stale gig-backed members that no longer exist in this chain (never prune gig_key IS NULL)
      const currentGigBacked = db
        .prepare(
          `SELECT id, url FROM repost_chain_members WHERE chain_key = ? AND gig_key IS NOT NULL`,
        )
        .all(acc.chainKey) as Array<{ id: number; url: string }>;
      const deleteMemberStmt = db.prepare(`DELETE FROM repost_chain_members WHERE id = ?`);
      for (const row of currentGigBacked) {
        if (!activeGigUrls.has(row.url)) {
          deleteMemberStmt.run(row.id);
        }
      }
    }

    // Remove auto-generated chains that no longer qualify and carry neither notes nor manual members
    let chainsRemoved = 0;
    const deleteChainStmt = db.prepare(`DELETE FROM repost_chains WHERE chain_key = ?`);
    for (const row of existingChainRows) {
      if (qualifyingChainKeys.has(row.chain_key)) continue;
      if (row.notes && row.notes.trim().length > 0) continue;
      const manualCount = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM repost_chain_members WHERE chain_key = ? AND gig_key IS NULL`,
        )
        .get(row.chain_key) as { cnt: number };
      if (manualCount.cnt > 0) continue;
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
  if (typeof filter.minDistinctUrls === "number") {
    where.push("distinct_url_count >= ?");
    params.push(filter.minDistinctUrls);
  }
  if (filter.reappearedOnly) {
    where.push("reappeared_count >= 1");
  }

  const limit = filter.limit ?? 50;
  const sql = `
    SELECT * FROM repost_chains
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY distinct_url_count DESC, reappeared_count DESC, last_seen_at DESC, chain_key ASC
    LIMIT ?
  `;
  params.push(limit);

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

/** The subject of an incident: an email address (or a "Name <address>") becomes its domain. */
function incidentSubject(entityName: string): string {
  const trimmed = entityName.trim();
  const match = /[a-z0-9._%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(trimmed);
  return match ? match[1]!.toLowerCase() : trimmed;
}

function deriveIncidentId(
  input: RecordScamIncidentInput,
  entityName: string,
  occurredAt: string,
): string {
  const hash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        input.category,
        foldText(entityName),
        occurredAt.slice(0, 10),
        (input.url ?? input.summary.slice(0, 80)).trim().toLowerCase(),
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  return `inc_${hash}`;
}

export function recordScamIncident(
  input: RecordScamIncidentInput,
  opts?: DbOption & { now?: string },
): StoredScamIncident {
  const db = dbOf(opts);
  if (!(SCAM_CATEGORIES as readonly string[]).includes(input.category)) {
    throw new Error(`Invalid scam incident category "${input.category}"`);
  }
  const sourceChannel = input.sourceChannel ?? "email";
  if (!(SCAM_SOURCE_CHANNELS as readonly string[]).includes(sourceChannel)) {
    throw new Error(`Invalid scam incident sourceChannel "${sourceChannel}"`);
  }
  // The subject is the company or sender domain, never a person: no sender
  // name or address is stored, and addresses in free text are redacted.
  const entityName = incidentSubject(input.entityName);
  if (!entityName) throw new Error("recordScamIncident: entityName is required");
  const summary = redactEmails(input.summary.trim());
  if (!summary) throw new Error("recordScamIncident: summary is required");

  const nowIso = opts?.now ?? new Date().toISOString();
  const occurredAt = input.occurredAt?.trim() || nowIso;
  const id = input.id?.trim() || deriveIncidentId(input, entityName, occurredAt);
  const rawDomain = input.senderDomain?.trim();
  const senderDomain = rawDomain
    ? rawDomain.replace(/^.*@/, "").toLowerCase() || null
    : extractDomain(input.senderEmail?.trim() || null);
  const evidenceExcerpt = input.evidenceExcerpt?.trim() ? redactEmails(input.evidenceExcerpt.trim()) : null;
  const verifiedInt = input.verified === false ? 0 : 1;

  db.prepare(
    `INSERT INTO scam_incidents (
      id, occurred_at, category, entity_name, sender_domain,
      platform_funnel_source, platform_funnel_target, gig_key, url, summary,
      evidence_excerpt, source_channel, verified, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      occurred_at = excluded.occurred_at,
      category = excluded.category,
      entity_name = excluded.entity_name,
      sender_domain = excluded.sender_domain,
      platform_funnel_source = excluded.platform_funnel_source,
      platform_funnel_target = excluded.platform_funnel_target,
      gig_key = excluded.gig_key,
      url = excluded.url,
      summary = excluded.summary,
      evidence_excerpt = excluded.evidence_excerpt,
      source_channel = excluded.source_channel,
      verified = excluded.verified`,
  ).run(
    id,
    occurredAt,
    input.category,
    entityName,
    senderDomain,
    input.platformFunnelSource?.trim() || null,
    input.platformFunnelTarget?.trim() || null,
    input.gigKey?.trim() || null,
    input.url?.trim() || null,
    summary,
    evidenceExcerpt,
    sourceChannel,
    verifiedInt,
    nowIso,
  );

  const saved = db
    .prepare(`SELECT * FROM scam_incidents WHERE id = ?`)
    .get(id) as unknown as ScamIncidentRow;
  return mapIncidentRow(saved);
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

  const limit = filter.limit ?? 50;
  const sql = `
    SELECT * FROM scam_incidents
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY occurred_at DESC, created_at DESC, id ASC
    LIMIT ?
  `;
  params.push(limit);

  const rows = db.prepare(sql).all(...params) as unknown as ScamIncidentRow[];
  return rows.map(mapIncidentRow);
}

// ---------------------------------------------------------------------------
// Entity label evidence. A staffing_agency / aggregator / platform_harvester
// label goes into an export as fact only with a stored reference to the
// receipt that shows it; a label that only the name lists above produce is
// "unverified".
// ---------------------------------------------------------------------------

export const LABEL_EVIDENCE_KINDS = ["receipt_message", "listing_url", "chain"] as const;
export type LabelEvidenceKind = (typeof LABEL_EVIDENCE_KINDS)[number];
export const LABELED_ENTITY_KINDS = ["staffing_agency", "aggregator", "platform_harvester"] as const;
export type LabeledEntityKind = (typeof LABELED_ENTITY_KINDS)[number];

export interface StoredEntityEvidence {
  id: number;
  company: string;
  normCompany: string;
  entityKind: LabeledEntityKind;
  evidenceKind: LabelEvidenceKind;
  evidenceRef: string;
  note: string | null;
  createdAt: string;
}

export interface RecordEntityEvidenceInput {
  company: string;
  entityKind: LabeledEntityKind;
  evidenceKind: LabelEvidenceKind;
  /** The receipt message id, the listing URL, or the repost chain key. */
  evidenceRef?: string;
  /** Several listing URLs at once (evidenceKind `listing_url`); one row each. */
  urls?: string[];
  note?: string | null;
}

interface EntityEvidenceRow {
  id: number;
  norm_company: string;
  company: string;
  entity_kind: LabeledEntityKind;
  evidence_kind: LabelEvidenceKind;
  evidence_ref: string;
  note: string | null;
  created_at: string;
}

function mapEvidenceRow(r: EntityEvidenceRow): StoredEntityEvidence {
  return {
    id: r.id,
    company: r.company,
    normCompany: r.norm_company,
    entityKind: r.entity_kind,
    evidenceKind: r.evidence_kind,
    evidenceRef: r.evidence_ref,
    note: r.note,
    createdAt: r.created_at,
  };
}

/** The key evidence is filed under; matches how platform rows group names. */
export function entityNormKey(company: string | null | undefined): string {
  if (!company) return "";
  return normalizeCompany(company) || foldText(company).trim();
}

/** `msg:<id>`, `url:<url>` or `chain:<key>`: how a reference prints in an export. */
export function formatEvidenceRef(e: Pick<StoredEntityEvidence, "evidenceKind" | "evidenceRef">): string {
  const prefix = e.evidenceKind === "receipt_message" ? "msg" : e.evidenceKind === "listing_url" ? "url" : "chain";
  return `${prefix}:${e.evidenceRef}`;
}

/**
 * Stores the evidence that backs an entity's label. The reference is checked:
 * a message id must be non-empty, a URL must be http(s), and a chain must
 * exist for the same company. Idempotent per (company, kind, reference).
 */
export function recordEntityEvidence(
  input: RecordEntityEvidenceInput,
  opts?: DbOption & { now?: string },
): StoredEntityEvidence[] {
  const db = dbOf(opts);
  const company = input.company.trim();
  const norm = entityNormKey(company);
  if (!norm) throw new Error("recordEntityEvidence: company is required");
  if (!(LABELED_ENTITY_KINDS as readonly string[]).includes(input.entityKind)) {
    throw new Error(`recordEntityEvidence: entityKind must be one of ${LABELED_ENTITY_KINDS.join(", ")}`);
  }
  if (!(LABEL_EVIDENCE_KINDS as readonly string[]).includes(input.evidenceKind)) {
    throw new Error(`recordEntityEvidence: evidenceKind must be one of ${LABEL_EVIDENCE_KINDS.join(", ")}`);
  }

  const refs = [
    ...(input.evidenceRef !== undefined ? [input.evidenceRef] : []),
    ...(input.urls ?? []),
  ]
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
  if (refs.length === 0) throw new Error("recordEntityEvidence: an evidence reference is required");
  if (input.urls && input.urls.length > 0 && input.evidenceKind !== "listing_url") {
    throw new Error("recordEntityEvidence: urls go with evidenceKind listing_url");
  }

  for (const ref of refs) {
    if (input.evidenceKind === "listing_url") {
      let url: URL;
      try {
        url = new URL(ref);
      } catch {
        throw new Error(`recordEntityEvidence: not a URL: ${ref}`);
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`recordEntityEvidence: listing URL must be http(s): ${ref}`);
      }
    } else if (input.evidenceKind === "chain") {
      const chain = db
        .prepare(`SELECT norm_company FROM repost_chains WHERE chain_key = ?`)
        .get(ref) as { norm_company: string } | undefined;
      if (!chain) throw new Error(`recordEntityEvidence: no repost chain ${ref}`);
      if (chain.norm_company !== normalizeCompany(company)) {
        throw new Error(`recordEntityEvidence: chain ${ref} belongs to another company`);
      }
    }
  }

  const createdAt = opts?.now ?? new Date().toISOString();
  const note = input.note?.trim() || null;
  const upsert = db.prepare(
    `INSERT INTO entity_label_evidence
       (norm_company, company, entity_kind, evidence_kind, evidence_ref, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(norm_company, entity_kind, evidence_kind, evidence_ref) DO UPDATE SET
       company = excluded.company,
       note = COALESCE(excluded.note, entity_label_evidence.note)`,
  );
  const select = db.prepare(
    `SELECT * FROM entity_label_evidence
     WHERE norm_company = ? AND entity_kind = ? AND evidence_kind = ? AND evidence_ref = ?`,
  );
  return withTransaction(db, () =>
    refs.map((ref) => {
      upsert.run(norm, company, input.entityKind, input.evidenceKind, ref, note, createdAt);
      return mapEvidenceRow(
        select.get(norm, input.entityKind, input.evidenceKind, ref) as unknown as EntityEvidenceRow,
      );
    }),
  );
}

export function listEntityEvidence(
  filter: { company?: string; entityKind?: LabeledEntityKind } = {},
  opts?: DbOption,
): StoredEntityEvidence[] {
  const db = dbOf(opts);
  const where: string[] = [];
  const params: string[] = [];
  if (filter.company) {
    where.push("norm_company = ?");
    params.push(entityNormKey(filter.company));
  }
  if (filter.entityKind) {
    where.push("entity_kind = ?");
    params.push(filter.entityKind);
  }
  const rows = db
    .prepare(
      `SELECT * FROM entity_label_evidence
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY norm_company ASC, entity_kind ASC, id ASC`,
    )
    .all(...params) as unknown as EntityEvidenceRow[];
  return rows.map(mapEvidenceRow);
}

export function deleteEntityEvidence(id: number, opts?: DbOption): boolean {
  const db = dbOf(opts);
  return Number(db.prepare(`DELETE FROM entity_label_evidence WHERE id = ?`).run(id).changes) > 0;
}

type EvidenceIndex = Map<string, StoredEntityEvidence[]>;

function loadEvidenceIndex(db: DatabaseSync): EvidenceIndex {
  const index: EvidenceIndex = new Map();
  const rows = db
    .prepare(`SELECT * FROM entity_label_evidence ORDER BY id ASC`)
    .all() as unknown as EntityEvidenceRow[];
  for (const r of rows) {
    const list = index.get(r.norm_company) ?? [];
    list.push(mapEvidenceRow(r));
    index.set(r.norm_company, list);
  }
  return index;
}

/**
 * The label an entity carries in a report. Stored evidence decides the kind
 * (the name list's suggestion wins a tie, then the order of
 * LABELED_ENTITY_KINDS reversed); without evidence a name-list label is
 * `unverified` and a plain employer is `none`.
 */
export function resolveEntityLabel(
  company: string | null | undefined,
  evidence: EvidenceIndex,
): EntityLabel {
  const suggested = classifyEntityKind(company);
  const rows = evidence.get(entityNormKey(company)) ?? [];
  if (rows.length > 0) {
    const counts = new Map<LabeledEntityKind, number>();
    for (const r of rows) counts.set(r.entityKind, (counts.get(r.entityKind) ?? 0) + 1);
    const kind = [...LABELED_ENTITY_KINDS]
      .reverse()
      .filter((k) => (counts.get(k) ?? 0) > 0)
      .sort(
        (a, b) =>
          Number(b === suggested) - Number(a === suggested) ||
          (counts.get(b) ?? 0) - (counts.get(a) ?? 0),
      )[0]!;
    return {
      entityKind: kind,
      labelStatus: "verified",
      labelEvidenceRefs: rows.filter((r) => r.entityKind === kind).map(formatEvidenceRef),
    };
  }
  return {
    entityKind: suggested,
    labelStatus: suggested === "employer" ? "none" : "unverified",
    labelEvidenceRefs: [],
  };
}

// ---------------------------------------------------------------------------
// Ghosting: no response / all applications.
// ---------------------------------------------------------------------------

type OutcomeCounts = Record<ApplicationOutcome, number>;

function emptyOutcomeCounts(): OutcomeCounts {
  return { applied_no_reply: 0, expired: 0, rejected: 0, advanced: 0, withdrawn: 0 };
}

function buildCohortStats(counts: OutcomeCounts, denominator: string): GhostingCohortStats {
  const total =
    counts.applied_no_reply + counts.expired + counts.rejected + counts.advanced + counts.withdrawn;
  const noResponse = counts.applied_no_reply + counts.expired;
  return {
    denominator,
    total,
    noResponse,
    appliedNoReply: counts.applied_no_reply,
    expired: counts.expired,
    rejected: counts.rejected,
    advanced: counts.advanced,
    withdrawn: counts.withdrawn,
    noResponsePct: pct(noResponse, total),
    appliedNoReplyPct: pct(counts.applied_no_reply, total),
    expiredPct: pct(counts.expired, total),
    rejectedPct: pct(counts.rejected, total),
    advancedPct: pct(counts.advanced, total),
    withdrawnPct: pct(counts.withdrawn, total),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Age band of an application, in whole days since it was submitted. */
export function ghostingAgeBand(submittedAt: string | null | undefined, nowMs: number): GhostingAgeBand {
  const ms = parseMs(submittedAt);
  if (ms === null) return "unknown";
  const days = Math.max(0, Math.floor((nowMs - ms) / DAY_MS));
  if (days <= 7) return "0-7";
  if (days <= 14) return "8-14";
  if (days <= 30) return "15-30";
  return "over 30";
}

export function getMarketForensicsReport(
  opts?: DbOption & { topLimit?: number; now?: string },
): MarketForensicsReport {
  const db = dbOf(opts);
  const generatedAt = opts?.now ?? new Date().toISOString();
  const topLimit = opts?.topLimit ?? 15;
  const nowMs = parseMs(generatedAt) ?? Date.now();

  // Labels come from stored evidence; the name lists only suggest.
  const evidence = loadEvidenceIndex(db);
  const labelCache = new Map<string, EntityLabel>();
  const labelOf = (company: string | null | undefined): EntityLabel => {
    const key = entityNormKey(company);
    let label = labelCache.get(key);
    if (!label) {
      label = resolveEntityLabel(company, evidence);
      labelCache.set(key, label);
    }
    return label;
  };

  // 1. Core gig metrics + harvester gig count
  const gigsRows = db
    .prepare(
      `SELECT key, company, title, status, outcome_reason, unavailable_since, reappeared_at
       FROM gigs`,
    )
    .all() as Array<{
    key: string;
    company: string | null;
    title: string;
    status: string;
    outcome_reason: string | null;
    unavailable_since: string | null;
    reappeared_at: string | null;
  }>;

  const totalGigs = gigsRows.length;
  let unavailableCount = 0;
  let reappearedCount = 0;
  let platformHarvesterGigs = 0;
  let verifiedPlatformHarvesterGigs = 0;

  const platformStatsMap = new Map<string, PlatformHarvesterEntry>();

  // An entity in the platform table is a platform harvester: verified when
  // evidence says so, otherwise (name list or incident category) unverified.
  const ensurePlatformEntry = (name: string) => {
    const norm = entityNormKey(name);
    let entry = platformStatsMap.get(norm);
    if (!entry) {
      const label = labelOf(name);
      const verified = label.labelStatus === "verified" && label.entityKind === "platform_harvester";
      entry = {
        platform: name.trim(),
        normCompany: norm,
        entityKind: "platform_harvester",
        labelStatus: verified ? "verified" : "unverified",
        labelEvidenceRefs: verified ? label.labelEvidenceRefs : [],
        gigCount: 0,
        appCount: 0,
        incidentCount: 0,
        chainCount: 0,
        reappearedCount: 0,
      };
      platformStatsMap.set(norm, entry);
    }
    return entry;
  };

  for (const g of gigsRows) {
    if (g.unavailable_since !== null) unavailableCount += 1;
    if (g.reappeared_at !== null) reappearedCount += 1;
    const label = labelOf(g.company);
    if (label.entityKind === "platform_harvester" && g.company) {
      platformHarvesterGigs += 1;
      if (label.labelStatus === "verified") verifiedPlatformHarvesterGigs += 1;
      const entry = ensurePlatformEntry(g.company);
      entry.gigCount += 1;
      if (g.reappeared_at !== null) entry.reappearedCount += 1;
    }
  }

  // 2. Chains data
  const allChainRows = db
    .prepare(
      `SELECT * FROM repost_chains
       ORDER BY distinct_url_count DESC, reappeared_count DESC, last_seen_at DESC, chain_key ASC`,
    )
    .all() as unknown as ChainRow[];

  const totalRepostChains = allChainRows.length;
  const multiUrlRoleCount = allChainRows.filter((c) => c.distinct_url_count >= 2).length;

  // Map chain_key -> chain info & gig_key -> chain info for ghosting cohorts
  const chainByKey = new Map<string, ChainRow>();
  for (const c of allChainRows) {
    chainByKey.set(c.chain_key, c);
    if (labelOf(c.company).entityKind === "platform_harvester") {
      const entry = ensurePlatformEntry(c.company);
      entry.chainCount += 1;
    }
  }

  const memberGigChainRows = db
    .prepare(
      `SELECT m.gig_key, c.distinct_url_count, c.reappeared_count
       FROM repost_chain_members m
       JOIN repost_chains c ON c.chain_key = m.chain_key
       WHERE m.gig_key IS NOT NULL`,
    )
    .all() as Array<{ gig_key: string; distinct_url_count: number; reappeared_count: number }>;

  const gigInRepostChain = new Set<string>();
  for (const r of memberGigChainRows) {
    if (r.distinct_url_count >= 2 || r.reappeared_count >= 1) {
      gigInRepostChain.add(r.gig_key);
    }
  }

  // 3. Top repeat-reposting companies (ranked by extra duplicate URLs = sum(distinct_url_count - 1))
  const byCompany = new Map<string, TopReposterRow>();
  for (const c of allChainRows) {
    const extra = Math.max(0, c.distinct_url_count - 1);
    if (extra <= 0 && c.reappeared_count <= 0) continue;
    let row = byCompany.get(c.norm_company);
    if (!row) {
      row = {
        company: c.company,
        normCompany: c.norm_company,
        ...labelOf(c.company),
        chainKeys: [],
        roleCount: 0,
        extraDuplicateUrls: 0,
        totalDistinctUrls: 0,
        reappearedCount: 0,
        applicationsCount: 0,
        interviewCount: 0,
        rejectionCount: 0,
      };
      byCompany.set(c.norm_company, row);
    }
    row.chainKeys.push(c.chain_key);
    row.roleCount += 1;
    row.extraDuplicateUrls += extra;
    row.totalDistinctUrls += c.distinct_url_count;
    row.reappearedCount += c.reappeared_count;
    row.applicationsCount += c.applications_count;
    row.interviewCount += c.interview_count;
    row.rejectionCount += c.rejection_count;
  }

  const topReposters = [...byCompany.values()]
    .sort(
      (a, b) =>
        b.extraDuplicateUrls - a.extraDuplicateUrls ||
        b.reappearedCount - a.reappearedCount ||
        b.roleCount - a.roleCount ||
        a.company.localeCompare(b.company),
    )
    .slice(0, topLimit);

  // 4. Applications -> ghosting headline, cohorts + platformHarvesterApps.
  // LEFT JOIN: an application whose listing row is gone still counts.
  const appRows = db
    .prepare(
      `SELECT a.gig_key, a.stage, a.submitted_at, g.company, g.title, g.status,
              g.outcome_reason, g.reappeared_at
       FROM applications a
       LEFT JOIN gigs g ON g.key = a.gig_key`,
    )
    .all() as Array<{
    gig_key: string;
    stage: string;
    submitted_at: string | null;
    company: string | null;
    title: string | null;
    status: string | null;
    outcome_reason: string | null;
    reappeared_at: string | null;
  }>;

  let platformHarvesterApps = 0;
  let verifiedPlatformHarvesterApps = 0;
  const headlineCounts = emptyOutcomeCounts();
  const bandCounts = new Map<GhostingAgeBand, OutcomeCounts>(
    GHOSTING_AGE_BANDS.map((b) => [b, emptyOutcomeCounts()]),
  );
  const cohortSameId = emptyOutcomeCounts();
  const cohortMultiId = emptyOutcomeCounts();
  const cohortSingle = emptyOutcomeCounts();

  for (const app of appRows) {
    const label = labelOf(app.company);
    if (label.entityKind === "platform_harvester" && app.company) {
      platformHarvesterApps += 1;
      if (label.labelStatus === "verified") verifiedPlatformHarvesterApps += 1;
      const entry = ensurePlatformEntry(app.company);
      entry.appCount += 1;
    }

    const outcome = classifyApplicationOutcome(app.stage, app.status, app.outcome_reason);
    headlineCounts[outcome] += 1;
    bandCounts.get(ghostingAgeBand(app.submitted_at, nowMs))![outcome] += 1;

    let multiId = gigInRepostChain.has(app.gig_key);
    // Also match via chain_key even if sync hasn't linked this exact member yet
    if (!multiId) {
      const k = repostChainKey(app.company, app.title);
      if (k) {
        const chain = chainByKey.get(k.chainKey);
        if (chain && (chain.distinct_url_count >= 2 || chain.reappeared_count >= 1)) {
          multiId = true;
        }
      }
    }

    // Exactly one cohort per application, so the cohorts add up.
    if (app.reappeared_at) cohortSameId[outcome] += 1;
    else if (multiId) cohortMultiId[outcome] += 1;
    else cohortSingle[outcome] += 1;
  }

  const ghosting: GhostingHeadline = {
    ...buildCohortStats(headlineCounts, "all applications"),
    byAgeBand: GHOSTING_AGE_BANDS.filter(
      (b) => b !== "unknown" || Object.values(bandCounts.get(b)!).some((n) => n > 0),
    ).map((band) => ({
      band,
      ...buildCohortStats(bandCounts.get(band)!, `applications submitted ${band === "unknown" ? "at an unknown date" : `${band} days ago`}`),
    })),
  };

  // 5. Scam incidents -> taxonomy + harvester funnel pairs
  const allIncidents = db
    .prepare(
      `SELECT * FROM scam_incidents ORDER BY occurred_at DESC, created_at DESC, id ASC`,
    )
    .all() as unknown as ScamIncidentRow[];

  const totalScamIncidents = allIncidents.length;
  const catCounts = new Map<ScamCategory, { count: number; verifiedCount: number }>();
  for (const cat of SCAM_CATEGORIES) {
    catCounts.set(cat, { count: 0, verifiedCount: 0 });
  }

  const funnelMap = new Map<string, PlatformFunnelPair>();

  for (const inc of allIncidents) {
    const bucket = catCounts.get(inc.category);
    if (bucket) {
      bucket.count += 1;
      if (inc.verified === 1) bucket.verifiedCount += 1;
    }

    if (
      inc.category === "platform_harvest" ||
      labelOf(inc.entity_name).entityKind === "platform_harvester"
    ) {
      const entry = ensurePlatformEntry(inc.entity_name);
      entry.incidentCount += 1;
    }

    if (inc.platform_funnel_source && inc.platform_funnel_target) {
      const src = inc.platform_funnel_source.trim();
      const dst = inc.platform_funnel_target.trim();
      if (src && dst) {
        const pairKey = `${foldText(src)}->${foldText(dst)}`;
        const existingPair = funnelMap.get(pairKey);
        if (!existingPair) {
          funnelMap.set(pairKey, {
            source: src,
            target: dst,
            incidentIds: [inc.id],
            incidentCount: 1,
            latestOccurredAt: inc.occurred_at,
          });
        } else {
          existingPair.incidentIds.push(inc.id);
          existingPair.incidentCount += 1;
          if (inc.occurred_at > existingPair.latestOccurredAt) {
            existingPair.latestOccurredAt = inc.occurred_at;
          }
        }
      }
    }
  }

  const byCategory: ScamCategoryCount[] = SCAM_CATEGORIES.map((category) => {
    const c = catCounts.get(category)!;
    return { category, count: c.count, verifiedCount: c.verifiedCount };
  }).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

  const recentIncidents = allIncidents
    .filter((i) => i.verified === 1)
    .slice(0, 25)
    .map(mapIncidentRow);

  const platforms = [...platformStatsMap.values()].sort(
    (a, b) =>
      b.appCount +
      b.incidentCount +
      b.gigCount -
      (a.appCount + a.incidentCount + a.gigCount) || a.platform.localeCompare(b.platform),
  );

  const funnels = [...funnelMap.values()].sort(
    (a, b) =>
      b.incidentCount - a.incidentCount || b.latestOccurredAt.localeCompare(a.latestOccurredAt),
  );

  const topChains = allChainRows.slice(0, 20).map((r) => mapChainRow(r));

  return {
    generatedAt,
    analyticsOnly: true,
    kpis: {
      totalGigs,
      unavailableCount,
      unavailablePct: pct(unavailableCount, totalGigs),
      reappearedCount,
      reappearedPct: pct(reappearedCount, totalGigs),
      multiUrlRoleCount,
      totalRepostChains,
      totalScamIncidents,
      platformHarvesterGigs,
      platformHarvesterApps,
      verifiedPlatformHarvesterGigs,
      verifiedPlatformHarvesterApps,
    },
    topReposters,
    ghosting,
    ghostingComparison: {
      sameIdReappeared: buildCohortStats(cohortSameId, "applications to a listing whose id came back"),
      multiIdReposted: buildCohortStats(cohortMultiId, "applications to a role posted under several ids"),
      singlePosting: buildCohortStats(cohortSingle, "applications to a single posting"),
    },
    platformHarvesterFunnels: {
      platforms,
      funnels,
    },
    scamTaxonomy: {
      byCategory,
      recentIncidents,
    },
    topChains,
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

// ---------------------------------------------------------------------------
// Export. Anonymized by default: entities become "Entity #n" and nothing that
// names a company or a person (summaries, excerpts, domains, URLs, chain
// titles, evidence references) leaves. The named export needs `named: true`
// and carries the evidence reference beside every named row.
// ---------------------------------------------------------------------------

export type ForensicsExportMode = "anonymized" | "named";

export interface ForensicsExportOptions {
  /** Export real entity names with their evidence. Off by default. */
  named?: boolean;
}

/** The kind column: the kind when evidence backs it, else "unverified". */
export type ExportedKind = string;

export interface ExportedReposterRow {
  entity: string;
  kind: ExportedKind;
  labelStatus: EntityLabelStatus;
  roles: number;
  extraDuplicateUrls: number;
  reappeared: number;
  applications: number;
  interviews: number;
  rejections: number;
  /** Named export only: label evidence plus the repost chains counted here. */
  evidence?: string[];
}

export interface ExportedPlatformRow {
  entity: string;
  kind: ExportedKind;
  labelStatus: EntityLabelStatus;
  gigs: number;
  applications: number;
  chains: number;
  reappeared: number;
  incidents: number;
  /** Named export only: the label evidence; empty when unverified. */
  evidence?: string[];
}

export interface ExportedFunnelRow {
  source: string;
  target: string;
  incidents: number;
  latest: string;
  /** Named export only: the incidents that show the funnel. */
  evidence?: string[];
}

export interface ExportedIncidentRow {
  date: string;
  category: ScamCategory;
  entity: string;
  funnel: { source: string; target: string } | null;
  /** Named export only. */
  senderDomain?: string | null;
  summary?: string;
  evidence?: string[];
}

export interface ExportedChainRow {
  chainKey: string;
  entity: string;
  title: string;
  distinctUrls: number;
  reappeared: number;
  applications: number;
  evidence: string[];
}

export interface ForensicsExport {
  title: string;
  generatedAt: string;
  analyticsOnly: true;
  mode: ForensicsExportMode;
  kpis: ForensicsKpis;
  ghosting: GhostingHeadline;
  ghostingComparison: GhostingComparison;
  topReposters: ExportedReposterRow[];
  platforms: ExportedPlatformRow[];
  funnels: ExportedFunnelRow[];
  scamTaxonomy: { byCategory: ScamCategoryCount[]; incidents: ExportedIncidentRow[] };
  /** Named export only: the chains are listing titles of real companies. */
  topChains?: ExportedChainRow[];
}

function exportedKind(label: EntityLabel): ExportedKind {
  if (label.labelStatus === "unverified") return "unverified";
  return ENTITY_KIND_LABELS[label.entityKind];
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}

/** The one model behind both the JSON and the Markdown export. */
export function buildForensicsExport(
  report: MarketForensicsReport,
  opts: ForensicsExportOptions = {},
): ForensicsExport {
  const named = opts.named === true;
  const aliases = new Map<string, string>();
  const entity = (name: string): string => {
    if (named) return name;
    const key = entityNormKey(name) || name;
    let alias = aliases.get(key);
    if (!alias) {
      alias = `Entity #${aliases.size + 1}`;
      aliases.set(key, alias);
    }
    return alias;
  };
  const withEvidence = <T extends object>(row: T, evidence: string[]): T & { evidence?: string[] } =>
    named ? { ...row, evidence } : row;

  const out: ForensicsExport = {
    title: "GigRadar Market Forensics Snapshot",
    generatedAt: report.generatedAt,
    analyticsOnly: true,
    mode: named ? "named" : "anonymized",
    kpis: report.kpis,
    ghosting: report.ghosting,
    ghostingComparison: report.ghostingComparison,
    topReposters: report.topReposters.map((r) =>
      withEvidence(
        {
          entity: entity(r.company),
          kind: exportedKind(r),
          labelStatus: r.labelStatus,
          roles: r.roleCount,
          extraDuplicateUrls: r.extraDuplicateUrls,
          reappeared: r.reappearedCount,
          applications: r.applicationsCount,
          interviews: r.interviewCount,
          rejections: r.rejectionCount,
        },
        uniq([...r.labelEvidenceRefs, ...r.chainKeys.map((k) => `chain:${k}`)]),
      ),
    ),
    platforms: report.platformHarvesterFunnels.platforms.map((p) =>
      withEvidence(
        {
          entity: entity(p.platform),
          kind: exportedKind(p),
          labelStatus: p.labelStatus,
          gigs: p.gigCount,
          applications: p.appCount,
          chains: p.chainCount,
          reappeared: p.reappearedCount,
          incidents: p.incidentCount,
        },
        p.labelEvidenceRefs,
      ),
    ),
    funnels: report.platformHarvesterFunnels.funnels.map((f) =>
      withEvidence(
        {
          source: entity(f.source),
          target: entity(f.target),
          incidents: f.incidentCount,
          latest: f.latestOccurredAt.slice(0, 10),
        },
        f.incidentIds.map((id) => `incident:${id}`),
      ),
    ),
    scamTaxonomy: {
      byCategory: report.scamTaxonomy.byCategory,
      incidents: report.scamTaxonomy.recentIncidents.map((inc) => {
        const row: ExportedIncidentRow = {
          date: inc.occurredAt.slice(0, 10),
          category: inc.category,
          entity: entity(inc.entityName),
          funnel:
            inc.platformFunnelSource && inc.platformFunnelTarget
              ? { source: entity(inc.platformFunnelSource), target: entity(inc.platformFunnelTarget) }
              : null,
        };
        if (!named) return row;
        return {
          ...row,
          senderDomain: inc.senderDomain,
          summary: inc.summary,
          evidence: [`incident:${inc.id}`, ...(inc.url ? [inc.url] : [])],
        };
      }),
    },
  };
  if (named) {
    out.topChains = report.topChains.map((c) => ({
      chainKey: c.chainKey,
      entity: c.company,
      title: c.title,
      distinctUrls: c.distinctUrlCount,
      reappeared: c.reappearedCount,
      applications: c.applicationsCount,
      evidence: [`chain:${c.chainKey}`],
    }));
  }
  return out;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
}

function evidenceCell(evidence: string[] | undefined): string {
  return evidence && evidence.length > 0 ? cell(evidence.join(", ")) : "none";
}

function countPct(n: number, p: number): string {
  return `${n} (${p}%)`;
}

const GHOSTING_TABLE_HEADER = [
  "| Applications | No response | Applied, no reply | Expired (pulled, no reply) | Rejected | Advanced | Withdrawn |",
  "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
];

function ghostingCells(c: GhostingCohortStats): string {
  return `${c.total} | ${countPct(c.noResponse, c.noResponsePct)} | ${countPct(c.appliedNoReply, c.appliedNoReplyPct)} | ${countPct(c.expired, c.expiredPct)} | ${countPct(c.rejected, c.rejectedPct)} | ${countPct(c.advanced, c.advancedPct)} | ${countPct(c.withdrawn, c.withdrawnPct)}`;
}

/**
 * Renders the export as Markdown. Anonymized unless `{ named: true }`; the
 * named form adds an Evidence column to every row that names an entity.
 */
export function toMarkdownReport(
  report: MarketForensicsReport,
  opts: ForensicsExportOptions = {},
): string {
  const x = buildForensicsExport(report, opts);
  const named = x.mode === "named";
  const ev = (evidence: string[] | undefined) => (named ? ` ${evidenceCell(evidence)} |` : "");
  const evHead = named ? " Evidence |" : "";
  const evRule = named ? " --- |" : "";

  const lines: string[] = [];
  lines.push(`# ${x.title}`);
  lines.push("");
  lines.push(
    `> Generated: ${x.generatedAt} | Mode: Analytics-Only (Non-Blocking) | Scope: ${named ? "Named Export (with evidence)" : "Anonymized Export"}`,
  );
  lines.push("");
  lines.push(
    named
      ? "_Entity kinds are shown only where a stored evidence reference backs them; a kind that only GigRadar's name list suggests reads \"unverified\"._"
      : "_Entities are anonymized. A kind is shown only where a stored evidence reference backs it; a kind that only GigRadar's name list suggests reads \"unverified\"._",
  );
  lines.push("");

  lines.push("## Executive KPIs");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Total Tracked Listings | ${x.kpis.totalGigs} |`);
  lines.push(`| Listings Pulled (Unavailable) | ${countPct(x.kpis.unavailableCount, x.kpis.unavailablePct)} of all listings |`);
  lines.push(`| Pulled & Reappeared | ${countPct(x.kpis.reappearedCount, x.kpis.reappearedPct)} of all listings |`);
  lines.push(
    `| Multi-ID Reposted Roles | ${x.kpis.multiUrlRoleCount} (across ${x.kpis.totalRepostChains} tracked chains) |`,
  );
  lines.push(
    `| Platform-Harvester Listings / Apps | ${x.kpis.platformHarvesterGigs} gigs / ${x.kpis.platformHarvesterApps} apps (evidence-backed: ${x.kpis.verifiedPlatformHarvesterGigs} / ${x.kpis.verifiedPlatformHarvesterApps}) |`,
  );
  lines.push(`| Logged Scam Incidents | ${x.kpis.totalScamIncidents} |`);
  lines.push("");

  const g = x.ghosting;
  lines.push("## Ghosting: No Response / All Applications");
  lines.push("");
  lines.push(
    `**${g.noResponse} of ${g.total} applications (${g.noResponsePct}%) got no response**: ${g.appliedNoReply} applied with no reply plus ${g.expired} whose listing was pulled without a reply. Denominator: all ${g.total} applications. An application counts as ghosted from the moment it has no reply; there is no waiting period. Replies: ${g.rejected} rejections, ${g.advanced} advanced. Withdrawn by the applicant: ${g.withdrawn} (counted as neither ghosting nor a reply).`,
  );
  lines.push("");
  lines.push("### Breakdown by Days Since Applying");
  lines.push("");
  lines.push("_A breakdown of the same applications, not a filter on the headline; the rows add up to the total._");
  lines.push("");
  lines.push(`| Days since applying ${GHOSTING_TABLE_HEADER[0]}`);
  lines.push(`| --- ${GHOSTING_TABLE_HEADER[1]}`);
  for (const b of g.byAgeBand) lines.push(`| ${b.band} | ${ghostingCells(b)} |`);
  lines.push(`| **All** | ${ghostingCells(g)} |`);
  lines.push("");
  lines.push("### By Listing Behavior");
  lines.push("");
  lines.push(
    "_Each application sits in exactly one cohort (same id came back, else posted under several ids, else a single posting), so the cohorts add up to the total. Percentages are over the cohort's own applications._",
  );
  lines.push("");
  lines.push(`| Cohort ${GHOSTING_TABLE_HEADER[0]}`);
  lines.push(`| --- ${GHOSTING_TABLE_HEADER[1]}`);
  const cohorts: Array<[string, GhostingCohortStats]> = [
    ["Same-ID Reappeared", x.ghostingComparison.sameIdReappeared],
    ["Multi-ID Reposted", x.ghostingComparison.multiIdReposted],
    ["Single Posting", x.ghostingComparison.singlePosting],
  ];
  for (const [label, c] of cohorts) lines.push(`| ${label} | ${ghostingCells(c)} |`);
  lines.push("");

  lines.push("## Top Repeat-Reposting Entities");
  lines.push("");
  if (x.topReposters.length === 0) {
    lines.push("_No repeat-reposting chains detected yet._");
  } else {
    lines.push(`| Entity | Kind | Roles | Extra Duplicate URLs | Reappeared | Apps | Interviews |${evHead}`);
    lines.push(`| --- | --- | ---: | ---: | ---: | ---: | ---: |${evRule}`);
    for (const r of x.topReposters) {
      lines.push(
        `| ${cell(r.entity)} | ${r.kind} | ${r.roles} | +${r.extraDuplicateUrls} | ${r.reappeared} | ${r.applications} | ${r.interviews} |${ev(r.evidence)}`,
      );
    }
  }
  lines.push("");

  lines.push("## Platform-Harvester & Talent-Pool Funnels");
  lines.push("");
  if (x.funnels.length > 0) {
    lines.push("### Observed Bait-and-Switch Funnels");
    lines.push("");
    lines.push(`| Source | Target | Incidents | Latest |${evHead}`);
    lines.push(`| --- | --- | ---: | --- |${evRule}`);
    for (const f of x.funnels) {
      lines.push(`| ${cell(f.source)} | ${cell(f.target)} | ${f.incidents} | ${f.latest} |${ev(f.evidence)}`);
    }
    lines.push("");
  }
  if (x.platforms.length === 0) {
    lines.push("_No platform-harvester activity recorded yet._");
  } else {
    lines.push(`| Platform | Kind | Gigs | Apps | Chains | Reappeared | Incidents |${evHead}`);
    lines.push(`| --- | --- | ---: | ---: | ---: | ---: | ---: |${evRule}`);
    for (const p of x.platforms) {
      lines.push(
        `| ${cell(p.entity)} | ${p.kind} | ${p.gigs} | ${p.applications} | ${p.chains} | ${p.reappeared} | ${p.incidents} |${ev(p.evidence)}`,
      );
    }
  }
  lines.push("");

  lines.push("## Fraud, Scam & Market Weirdness Taxonomy");
  lines.push("");
  lines.push("| Category | Total | Verified |");
  lines.push("| --- | ---: | ---: |");
  for (const c of x.scamTaxonomy.byCategory) {
    if (c.count === 0) continue;
    lines.push(`| ${SCAM_CATEGORY_LABELS[c.category]} (\`${c.category}\`) | ${c.count} | ${c.verifiedCount} |`);
  }
  if (x.scamTaxonomy.byCategory.every((c) => c.count === 0)) {
    lines.push("| _No incidents logged yet_ | 0 | 0 |");
  }
  lines.push("");

  if (x.scamTaxonomy.incidents.length > 0) {
    lines.push("### Verified Incident Receipts");
    lines.push("");
    lines.push(`| Date | Category | Entity | Funnel |${named ? " Sender Domain | Summary | Evidence |" : ""}`);
    lines.push(`| --- | --- | --- | --- |${named ? " --- | --- | --- |" : ""}`);
    for (const inc of x.scamTaxonomy.incidents) {
      const funnel = inc.funnel ? `${cell(inc.funnel.source)} -> ${cell(inc.funnel.target)}` : "";
      const namedCells = named
        ? ` ${inc.senderDomain ? `\`${inc.senderDomain}\`` : ""} | ${cell(inc.summary ?? "")} | ${evidenceCell(inc.evidence)} |`
        : "";
      lines.push(`| ${inc.date} | \`${inc.category}\` | ${cell(inc.entity)} | ${funnel} |${namedCells}`);
    }
    lines.push("");
  }

  if (named && x.topChains && x.topChains.length > 0) {
    lines.push("## Top Repost Chains");
    lines.push("");
    lines.push("| Entity | Role | Distinct URLs | Reappeared | Apps | Evidence |");
    lines.push("| --- | --- | ---: | ---: | ---: | --- |");
    for (const c of x.topChains) {
      lines.push(
        `| ${cell(c.entity)} | ${cell(c.title)} | ${c.distinctUrls} | ${c.reappeared} | ${c.applications} | ${evidenceCell(c.evidence)} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}
