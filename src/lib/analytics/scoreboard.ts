// Conversion Attribution & Diagnostics Engine (#443 / PANT-2812).
// Computes structured, deterministic rollups directly from gigs.db:
// - All-time monthly + rolling daily time-series stacked by platform family
// - Separate estimatedCohorts overlay (from application_cohorts)
// - Channel mix shift detector (recent 7d vs baseline prior 7-30d + apply_queue)
// - Response-lag adjusted attribution (>= maturityDays mature vs < maturityDays in-flight)
// - Resume / tailoring, role-track, channel and approach conversion attribution
// - Ghost / repost / pulled-listing exposure and deterministic diagnostic flags
import type { DatabaseSync } from "node:sqlite";
import { platformForUrl } from "../apply/queue.js";
import { APPROACHES, isApproach, type Approach } from "./approach.js";
import { listApplicationCohorts, type ApplicationCohort } from "../store/application-cohorts.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";

export const PLATFORM_FAMILIES = [
  "LinkedIn",
  "Direct ATS",
  "Wellfound",
  "Fractional Boards",
  "ApplyBlast/Relayed",
  "Other",
] as const;
export type PlatformFamily = (typeof PLATFORM_FAMILIES)[number];

export const ROLE_TRACKS = [
  "Exec CTO/VP/Head",
  "FDE / Solutions Arch",
  "Director / EM / Lead",
  "Principal / Staff / Arch",
  "AI / ML Eng",
  "Senior / Other",
] as const;
export type RoleTrack = (typeof ROLE_TRACKS)[number];

export type ScoreboardGroupBy = "all" | "platform" | "resume" | "role_track" | "channel" | "approach";

/** Approach buckets in order; "unset" holds rows not yet recorded or backfilled (see approach.ts). */
export const APPROACH_BUCKETS = [...APPROACHES, "unset"] as const;
export type ApproachBucket = (typeof APPROACH_BUCKETS)[number];

export interface AnalyticsScoreboardOptions extends DbOption {
  /** Rolling daily time-series window in days (default 30, clamped 7..365). */
  windowDays?: number;
  /** Whether to include estimated unconfirmed cohorts from application_cohorts (default true). */
  includeEstimatedCohorts?: boolean;
  /** Which attribution breakdowns to include (default "all"). */
  groupBy?: ScoreboardGroupBy;
  /** Minimum age in days before an unanswered application counts as mature/silent (default 10). */
  maturityDays?: number;
  /** Reference timestamp for deterministic calculations/tests (defaults to Date.now()). */
  now?: string | number;
}

export interface TimeSeriesPoint {
  period: string;
  total: number;
  byPlatform: Record<PlatformFamily, number>;
}

export interface ChannelMixWindow {
  total: number;
  byPlatform: Record<PlatformFamily, number>;
  shareByPlatform: Record<PlatformFamily, number>;
}

export interface ChannelDriftAlert {
  code: "single_channel_concentration" | "queued_channel_stalled";
  severity: "warn" | "critical";
  platformFamily: PlatformFamily;
  message: string;
  recentCount: number;
  recentShare: number;
  baselineShare: number;
  queuedCount: number;
}

export interface AttributionBucket {
  key: string;
  n: number;
  matureN: number;
  inFlight: number;
  viewed: number;
  positiveStage: number;
  rejected: number;
  withdrawn: number;
  rolePulled: number;
  silentExpired: number;
  viewedRate: number;
  positiveRate: number;
  maturePositiveRate: number | null;
  rejectionRate: number;
  rolePulledRate: number;
  silentExpiredRate: number | null;
  trackStatus?: "winning" | "over_invested_zero_yield" | "neutral";
}

export interface DiagnosticRecommendation {
  id: string;
  severity: "info" | "warn" | "critical";
  category: "attribution" | "channel_mix" | "role_track" | "tailoring" | "market_quality" | "approach";
  message: string;
  evidence: Record<string, number | string | null>;
}

export interface AnalyticsScoreboard {
  generatedAt: string;
  windowDays: number;
  maturityDays: number;
  kpis: {
    verifiedApplications: number;
    datedApplications: number;
    undatedApplications: number;
    matureApplications: number;
    inFlightApplications: number;
    viewedCount: number;
    positiveStageCount: number;
    interviewRoundCount: number;
    rejectedCount: number;
    withdrawnCount: number;
    rolePulledCount: number;
    silentExpiredCount: number;
    positiveRate: number;
    maturePositiveRate: number | null;
    rejectionRate: number;
    silentExpiredRate: number | null;
    queuedTotal: number;
    resumeAttributionCoverage: {
      attributedCount: number;
      unattributedCount: number;
      coverageRate: number;
    };
    tailoredCount: number;
    approachCoverage: {
      setCount: number;
      recordedCount: number;
      unsetCount: number;
    };
    repostExposure: {
      repostedCount: number;
      pulledCount: number;
      pulledOrRepostedCount: number;
      pulledOrRepostedRate: number;
    };
  };
  timeSeries: {
    monthly: TimeSeriesPoint[];
    daily: TimeSeriesPoint[];
    undatedCount: number;
  };
  estimatedCohorts: {
    included: boolean;
    cohorts: ApplicationCohort[];
    verifiedRelayedTotal: number;
    estimatedMinTotal: number;
    estimatedMaxTotal: number;
  };
  channelMixDrift: {
    recentWindowDays: number;
    baselineWindowDays: number;
    recent: ChannelMixWindow;
    baseline: ChannelMixWindow;
    queuedByPlatform: Record<PlatformFamily, number>;
    alerts: ChannelDriftAlert[];
  };
  attribution: {
    byChannel?: AttributionBucket[];
    byResume?: AttributionBucket[];
    byTailoring?: AttributionBucket[];
    byRoleTrack?: AttributionBucket[];
    /** Outcomes by how the application was approached (PANT-3577). */
    byApproach?: AttributionBucket[];
  };
  diagnostics: DiagnosticRecommendation[];
}

const DIRECT_ATS_TOKENS = new Set([
  "greenhouse",
  "ashby",
  "lever",
  "workable",
  "workday",
  "rippling",
  "smartrecruiters",
  "icims",
  "jobvite",
  "bamboohr",
  "direct",
  "direct-ats",
  "ats",
]);

const FRACTIONAL_BOARD_TOKENS = new Set([
  "gofractional",
  "fractionaljobs",
  "fractionaljobs.io",
  "fractionus",
  "fractionalfinders",
  "ateam",
  "a.team",
  "catalant",
  "braintrust",
  "talenthop",
  "ladders",
  "axialsearch",
]);

const POSITIVE_STAGES = new Set(["assessment", "screen", "proposed", "interview", "offer"]);
const VIEWED_OR_POSITIVE_STAGES = new Set(["viewed", "assessment", "screen", "proposed", "interview", "offer"]);

function emptyPlatformCounts(): Record<PlatformFamily, number> {
  return {
    LinkedIn: 0,
    "Direct ATS": 0,
    Wellfound: 0,
    "Fractional Boards": 0,
    "ApplyBlast/Relayed": 0,
    Other: 0,
  };
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function pct(value: number): string {
  return `${Math.round(value * 1000) / 10}%`;
}

/** Deterministic platform family classifier for applications and queue rows. */
export function classifyPlatformFamily(input: {
  channel?: string | null;
  sourceId?: string | null;
  url?: string | null;
  atsUrl?: string | null;
  boardUrl?: string | null;
  platform?: string | null;
}): PlatformFamily {
  const candidates = [
    input.channel,
    input.platform,
    input.sourceId,
    input.atsUrl ? platformForUrl(input.atsUrl) : undefined,
    input.boardUrl ? platformForUrl(input.boardUrl) : undefined,
    input.url ? platformForUrl(input.url) : undefined,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());

  const urls = [input.atsUrl, input.boardUrl, input.url]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.toLowerCase());

  for (const token of candidates) {
    if (token.includes("applyblast") || token.includes("relayed")) return "ApplyBlast/Relayed";
  }
  for (const token of candidates) {
    if (token.includes("linkedin")) return "LinkedIn";
  }
  for (const url of urls) {
    if (url.includes("linkedin.com")) return "LinkedIn";
  }
  for (const token of candidates) {
    if (token.includes("wellfound") || token.includes("angel.co")) return "Wellfound";
  }
  for (const url of urls) {
    if (url.includes("wellfound.com") || url.includes("angel.co")) return "Wellfound";
  }
  for (const token of candidates) {
    if (DIRECT_ATS_TOKENS.has(token)) return "Direct ATS";
  }
  for (const token of candidates) {
    if (FRACTIONAL_BOARD_TOKENS.has(token)) return "Fractional Boards";
  }
  for (const url of urls) {
    if (
      url.includes("gofractional") ||
      url.includes("fractionaljobs") ||
      url.includes("fractionus") ||
      url.includes("fractionalfinders") ||
      url.includes("a.team") ||
      url.includes("catalant") ||
      url.includes("usebraintrust") ||
      url.includes("braintrust")
    ) {
      return "Fractional Boards";
    }
  }
  return "Other";
}

/** Deterministic role-track classifier based on gig title. */
export function classifyRoleTrack(title: string | null | undefined): RoleTrack {
  const t = (title ?? "").trim();
  if (!t) return "Senior / Other";
  if (
    /\b(?:forward[- ]deployed|fde|solutions?\s+architect|field\s+(?:cto|engineer|architect)|pre-?sales|customer\s+engineer|sales\s+engineer)\b/i.test(
      t,
    )
  ) {
    return "FDE / Solutions Arch";
  }
  if (
    /\b(?:cto|chief\s+(?:technology|ai|product|information|technical)\s+officer|vp\b|vice\s+president|head\s+of\s+(?:engineering|technology|ai|platform|architecture|product))\b/i.test(
      t,
    )
  ) {
    return "Exec CTO/VP/Head";
  }
  if (
    /\b(?:director|engineering\s+manager|software\s+manager|\bem\b|tech(?:nical)?\s+lead|team\s+lead|manager,?\s+engineering)\b/i.test(
      t,
    )
  ) {
    return "Director / EM / Lead";
  }
  if (
    /\b(?:principal|staff|distinguished|fellow|enterprise\s+architect|systems?\s+architect|platform\s+architect|cloud\s+architect|software\s+architect|\barchitect\b)\b/i.test(
      t,
    )
  ) {
    return "Principal / Staff / Arch";
  }
  if (
    /\b(?:ai\b|ml\b|machine\s+learning|llm|genai|generative\s+ai|deep\s+learning|nlp|computer\s+vision|applied\s+scientist|data\s+scientist)\b/i.test(
      t,
    )
  ) {
    return "AI / ML Eng";
  }
  return "Senior / Other";
}

interface RawAppRow {
  gig_key: string;
  channel: string;
  resume_used: string | null;
  submitted_at: string;
  stage: string;
  date_known: number;
  ats_url: string | null;
  board_url: string | null;
  tailored_resume_id: number | null;
  source_id: string | null;
  title: string | null;
  company: string | null;
  url: string | null;
  unavailable_since: string | null;
  reappeared_at: string | null;
  approach: string | null;
  approach_provenance: string | null;
}

interface EnrichedApp {
  gigKey: string;
  approach: ApproachBucket;
  approachRecorded: boolean;
  platformFamily: PlatformFamily;
  roleTrack: RoleTrack;
  resumeKey: string;
  hasResumeAttribution: boolean;
  isTailored: boolean;
  dateKnown: boolean;
  submittedDay: string;
  submittedMonth: string;
  submittedMs: number;
  ageDays: number;
  isMature: boolean;
  inFlight: boolean;
  viewed: boolean;
  positiveStage: boolean;
  rejected: boolean;
  withdrawn: boolean;
  rolePulled: boolean;
  isReposted: boolean;
  silentExpired: boolean;
}

function toShareMap(counts: Record<PlatformFamily, number>, total: number): Record<PlatformFamily, number> {
  const shares = emptyPlatformCounts();
  if (total <= 0) return shares;
  for (const family of PLATFORM_FAMILIES) {
    shares[family] = round4(counts[family] / total);
  }
  return shares;
}

function summarizeBuckets(
  apps: readonly EnrichedApp[],
  keyFn: (app: EnrichedApp) => string,
  orderedKeys?: readonly string[],
): AttributionBucket[] {
  const map = new Map<string, EnrichedApp[]>();
  if (orderedKeys) {
    for (const key of orderedKeys) map.set(key, []);
  }
  for (const app of apps) {
    const key = keyFn(app);
    const list = map.get(key);
    if (list) list.push(app);
    else map.set(key, [app]);
  }

  const buckets: AttributionBucket[] = [];
  for (const [key, list] of map.entries()) {
    if (!orderedKeys && list.length === 0) continue;
    const n = list.length;
    const matureN = list.filter((a) => a.isMature).length;
    const inFlight = list.filter((a) => a.inFlight).length;
    const viewed = list.filter((a) => a.viewed).length;
    const positiveStage = list.filter((a) => a.positiveStage).length;
    const rejected = list.filter((a) => a.rejected).length;
    const withdrawn = list.filter((a) => a.withdrawn).length;
    const rolePulled = list.filter((a) => a.rolePulled).length;
    const silentExpired = list.filter((a) => a.silentExpired).length;

    buckets.push({
      key,
      n,
      matureN,
      inFlight,
      viewed,
      positiveStage,
      rejected,
      withdrawn,
      rolePulled,
      silentExpired,
      viewedRate: n > 0 ? round4(viewed / n) : 0,
      positiveRate: n > 0 ? round4(positiveStage / n) : 0,
      maturePositiveRate: matureN > 0 ? round4(positiveStage / matureN) : null,
      rejectionRate: n > 0 ? round4(rejected / n) : 0,
      rolePulledRate: n > 0 ? round4(rolePulled / n) : 0,
      silentExpiredRate: matureN > 0 ? round4(silentExpired / matureN) : null,
    });
  }

  if (!orderedKeys) {
    buckets.sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
  }
  return buckets;
}

function buildDailySeries(
  apps: readonly EnrichedApp[],
  windowDays: number,
  nowMs: number,
): TimeSeriesPoint[] {
  const dayMap = new Map<string, Record<PlatformFamily, number>>();
  const startDayMs = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate(),
  ) - (windowDays - 1) * 86_400_000;

  const days: string[] = [];
  for (let i = 0; i < windowDays; i++) {
    const dayStr = new Date(startDayMs + i * 86_400_000).toISOString().slice(0, 10);
    days.push(dayStr);
    dayMap.set(dayStr, emptyPlatformCounts());
  }

  for (const app of apps) {
    if (!app.dateKnown) continue;
    const bucket = dayMap.get(app.submittedDay);
    if (bucket) {
      bucket[app.platformFamily] += 1;
    }
  }

  return days.map((period) => {
    const byPlatform = dayMap.get(period)!;
    const total = PLATFORM_FAMILIES.reduce((sum, f) => sum + byPlatform[f], 0);
    return { period, total, byPlatform };
  });
}

function buildMonthlySeries(apps: readonly EnrichedApp[]): TimeSeriesPoint[] {
  const monthMap = new Map<string, Record<PlatformFamily, number>>();
  for (const app of apps) {
    if (!app.dateKnown || !app.submittedMonth) continue;
    let bucket = monthMap.get(app.submittedMonth);
    if (!bucket) {
      bucket = emptyPlatformCounts();
      monthMap.set(app.submittedMonth, bucket);
    }
    bucket[app.platformFamily] += 1;
  }
  return [...monthMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, byPlatform]) => ({
      period,
      total: PLATFORM_FAMILIES.reduce((sum, f) => sum + byPlatform[f], 0),
      byPlatform,
    }));
}

function safeQuerySet(db: DatabaseSync, sql: string): Set<string> {
  try {
    const rows = db.prepare(sql).all() as Array<{ gig_key?: string | null }>;
    const set = new Set<string>();
    for (const row of rows) {
      if (row.gig_key) set.add(row.gig_key);
    }
    return set;
  } catch {
    return new Set<string>();
  }
}

export function getAnalyticsScoreboard(options: AnalyticsScoreboardOptions = {}): AnalyticsScoreboard {
  const db = options.db ?? getDb();
  const windowDays = Math.max(7, Math.min(365, Math.floor(options.windowDays ?? 30)));
  const maturityDays = Math.max(1, Math.min(90, Math.floor(options.maturityDays ?? 10)));
  const includeEstimatedCohorts = options.includeEstimatedCohorts !== false;
  const groupBy: ScoreboardGroupBy = options.groupBy ?? "all";
  const nowDate = options.now !== undefined ? new Date(options.now) : new Date();
  const nowMs = nowDate.getTime();
  const generatedAt = nowDate.toISOString();

  const rawApps = db
    .prepare(
      `SELECT
        a.gig_key,
        a.channel,
        a.resume_used,
        a.submitted_at,
        a.stage,
        a.date_known,
        a.ats_url,
        a.board_url,
        a.tailored_resume_id,
        g.source_id,
        g.title,
        g.company,
        g.url,
        g.unavailable_since,
        g.reappeared_at,
        a.approach,
        a.approach_provenance
      FROM applications a
      LEFT JOIN gigs g ON g.key = a.gig_key
      ORDER BY a.submitted_at ASC`,
    )
    .all() as unknown as RawAppRow[];

  const viewedHistoryKeys = safeQuerySet(
    db,
    "SELECT DISTINCT gig_key FROM application_stage_history WHERE to_stage IN ('viewed', 'assessment', 'screen', 'proposed', 'interview', 'offer')",
  );
  const positiveHistoryKeys = safeQuerySet(
    db,
    "SELECT DISTINCT gig_key FROM application_stage_history WHERE to_stage IN ('assessment', 'screen', 'proposed', 'interview', 'offer')",
  );
  const interviewRoundKeys = safeQuerySet(db, "SELECT DISTINCT gig_key FROM interview_rounds");
  const repostedChainKeys = safeQuerySet(
    db,
    `SELECT DISTINCT m.gig_key
     FROM repost_chain_members m
     JOIN repost_chains c ON c.chain_key = m.chain_key
     WHERE m.gig_key IS NOT NULL
       AND (c.listing_count > 1 OR c.same_board_repost_count > 0 OR c.reappeared_count > 0)`,
  );

  const enriched: EnrichedApp[] = rawApps.map((row) => {
    const dateKnown = row.date_known !== 0;
    const parsedMs = Date.parse(row.submitted_at);
    const submittedMs = Number.isFinite(parsedMs) ? parsedMs : nowMs;
    const ageDays = Math.max(0, (nowMs - submittedMs) / 86_400_000);
    const isMature = !dateKnown || ageDays >= maturityDays;

    const stage = (row.stage || "applied").toLowerCase();
    const positiveStage =
      POSITIVE_STAGES.has(stage) || positiveHistoryKeys.has(row.gig_key) || interviewRoundKeys.has(row.gig_key);
    const viewed = VIEWED_OR_POSITIVE_STAGES.has(stage) || viewedHistoryKeys.has(row.gig_key) || positiveStage;
    const rejected = stage === "rejected";
    const withdrawn = stage === "withdrawn";
    const rolePulled = row.unavailable_since !== null && row.unavailable_since !== "";
    const isReposted =
      repostedChainKeys.has(row.gig_key) || (row.reappeared_at !== null && row.reappeared_at !== "");

    const hasTerminalOrPositive = positiveStage || rejected || withdrawn;
    const inFlight = !isMature && !hasTerminalOrPositive && stage !== "expired" && stage !== "ghosted";
    const silentExpired =
      !hasTerminalOrPositive &&
      (stage === "expired" || stage === "ghosted" || (isMature && (stage === "applied" || stage === "viewed")));

    const trimmedResume = row.resume_used?.trim() || "";
    const hasResumeAttribution = trimmedResume.length > 0;
    const isoDay = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString().slice(0, 10) : "";

    return {
      gigKey: row.gig_key,
      approach: isApproach(row.approach) ? (row.approach as Approach) : "unset",
      approachRecorded: row.approach_provenance === "recorded",
      platformFamily: classifyPlatformFamily({
        channel: row.channel,
        sourceId: row.source_id,
        url: row.url,
        atsUrl: row.ats_url,
        boardUrl: row.board_url,
      }),
      roleTrack: classifyRoleTrack(row.title),
      resumeKey: hasResumeAttribution ? trimmedResume : "Unattributed",
      hasResumeAttribution,
      isTailored: row.tailored_resume_id !== null && row.tailored_resume_id !== undefined,
      dateKnown,
      submittedDay: isoDay,
      submittedMonth: isoDay ? isoDay.slice(0, 7) : "",
      submittedMs,
      ageDays,
      isMature,
      inFlight,
      viewed,
      positiveStage,
      rejected,
      withdrawn,
      rolePulled,
      isReposted,
      silentExpired,
    };
  });

  // Time series
  const monthly = buildMonthlySeries(enriched);
  const daily = buildDailySeries(enriched, windowDays, nowMs);
  const undatedCount = enriched.filter((a) => !a.dateKnown).length;

  // Estimated cohorts
  const cohorts = includeEstimatedCohorts ? listApplicationCohorts({ db }) : [];
  const verifiedRelayedTotal = cohorts.reduce((sum, c) => sum + c.verifiedRelayedCount, 0);
  const estimatedMinTotal = cohorts.reduce((sum, c) => sum + (c.estimatedMin ?? 0), 0);
  const estimatedMaxTotal = cohorts.reduce((sum, c) => sum + (c.estimatedMax ?? 0), 0);

  // Channel mix shift detector: recent 7d vs prior 7..30d
  const recentWindowDays = 7;
  const baselineWindowDays = 23; // days 7..30 prior to now
  const recentStartMs = nowMs - recentWindowDays * 86_400_000;
  const baselineStartMs = nowMs - 30 * 86_400_000;

  const recentCounts = emptyPlatformCounts();
  const baselineCounts = emptyPlatformCounts();
  let recentTotal = 0;
  let baselineTotal = 0;

  for (const app of enriched) {
    if (!app.dateKnown) continue;
    if (app.submittedMs >= recentStartMs && app.submittedMs <= nowMs) {
      recentCounts[app.platformFamily] += 1;
      recentTotal += 1;
    } else if (app.submittedMs >= baselineStartMs && app.submittedMs < recentStartMs) {
      baselineCounts[app.platformFamily] += 1;
      baselineTotal += 1;
    }
  }

  const recentShare = toShareMap(recentCounts, recentTotal);
  const baselineShare = toShareMap(baselineCounts, baselineTotal);

  const queuedByPlatform = emptyPlatformCounts();
  let queuedTotal = 0;
  try {
    const queueRows = db
      .prepare("SELECT platform, url FROM apply_queue WHERE state = 'queued'")
      .all() as Array<{ platform: string; url: string }>;
    for (const q of queueRows) {
      const fam = classifyPlatformFamily({ platform: q.platform, url: q.url });
      queuedByPlatform[fam] += 1;
      queuedTotal += 1;
    }
  } catch {
    // apply_queue may not exist in minimal test fixtures
  }

  const alerts: ChannelDriftAlert[] = [];
  if (recentTotal >= 5) {
    for (const family of PLATFORM_FAMILIES) {
      if (recentShare[family] > 0.75) {
        alerts.push({
          code: "single_channel_concentration",
          severity: recentShare[family] >= 0.85 ? "critical" : "warn",
          platformFamily: family,
          message: `${pct(recentShare[family])} of applications in the last 7d went to ${family} (${recentCounts[family]}/${recentTotal}; baseline ${pct(baselineShare[family])}).`,
          recentCount: recentCounts[family],
          recentShare: recentShare[family],
          baselineShare: baselineShare[family],
          queuedCount: queuedByPlatform[family],
        });
      }
    }
  }
  for (const family of ["Direct ATS", "Wellfound"] as const) {
    if (recentCounts[family] === 0 && queuedByPlatform[family] > 0) {
      alerts.push({
        code: "queued_channel_stalled",
        severity: "warn",
        platformFamily: family,
        message: `0 ${family} applications sent in the last 7d while ${queuedByPlatform[family]} item(s) sit queued in apply_queue.`,
        recentCount: 0,
        recentShare: 0,
        baselineShare: baselineShare[family],
        queuedCount: queuedByPlatform[family],
      });
    }
  }

  // Attribution breakdowns
  const byChannelAll = summarizeBuckets(enriched, (a) => a.platformFamily, PLATFORM_FAMILIES);
  const byResumeAll = summarizeBuckets(enriched, (a) => a.resumeKey);
  const byTailoringAll = summarizeBuckets(
    enriched,
    (a) => (a.isTailored ? "Tailored" : "Base / Unattributed"),
    ["Tailored", "Base / Unattributed"],
  );
  const byRoleTrackAll = summarizeBuckets(enriched, (a) => a.roleTrack, ROLE_TRACKS);
  const byApproachAll = summarizeBuckets(enriched, (a) => a.approach, APPROACH_BUCKETS);

  // Mark winning vs over-invested zero-yield role tracks
  const tracksWithPositive = byRoleTrackAll.filter((b) => b.positiveStage > 0);
  const bestPositiveRate = tracksWithPositive.reduce((max, b) => Math.max(max, b.positiveRate), 0);
  for (const bucket of byRoleTrackAll) {
    if (bucket.positiveStage > 0 && bucket.positiveRate === bestPositiveRate) {
      bucket.trackStatus = "winning";
    } else if (bucket.matureN >= 5 && bucket.positiveStage === 0) {
      bucket.trackStatus = "over_invested_zero_yield";
    } else {
      bucket.trackStatus = "neutral";
    }
  }

  const attribution: AnalyticsScoreboard["attribution"] = {};
  if (groupBy === "all" || groupBy === "channel" || groupBy === "platform") {
    attribution.byChannel = byChannelAll;
  }
  if (groupBy === "all" || groupBy === "resume") {
    attribution.byResume = byResumeAll;
    attribution.byTailoring = byTailoringAll;
  }
  if (groupBy === "all" || groupBy === "role_track") {
    attribution.byRoleTrack = byRoleTrackAll;
  }
  if (groupBy === "all" || groupBy === "approach") {
    attribution.byApproach = byApproachAll;
  }

  // KPIs
  const verifiedApplications = enriched.length;
  const matureApplications = enriched.filter((a) => a.isMature).length;
  const inFlightApplications = enriched.filter((a) => a.inFlight).length;
  const viewedCount = enriched.filter((a) => a.viewed).length;
  const positiveStageCount = enriched.filter((a) => a.positiveStage).length;
  const rejectedCount = enriched.filter((a) => a.rejected).length;
  const withdrawnCount = enriched.filter((a) => a.withdrawn).length;
  const rolePulledCount = enriched.filter((a) => a.rolePulled).length;
  const silentExpiredCount = enriched.filter((a) => a.silentExpired).length;
  const attributedCount = enriched.filter((a) => a.hasResumeAttribution).length;
  const unattributedCount = verifiedApplications - attributedCount;
  const coverageRate = verifiedApplications > 0 ? round4(attributedCount / verifiedApplications) : 0;
  const tailoredCount = enriched.filter((a) => a.isTailored).length;
  const approachUnsetCount = enriched.filter((a) => a.approach === "unset").length;
  const approachRecordedCount = enriched.filter((a) => a.approachRecorded).length;
  const repostedCount = enriched.filter((a) => a.isReposted).length;
  const pulledOrRepostedCount = enriched.filter((a) => a.rolePulled || a.isReposted).length;
  const pulledOrRepostedRate = verifiedApplications > 0 ? round4(pulledOrRepostedCount / verifiedApplications) : 0;

  // Deterministic diagnostic recommendations
  const diagnostics: DiagnosticRecommendation[] = [];

  if (verifiedApplications > 0 && unattributedCount / verifiedApplications >= 0.5) {
    const missingRate = round4(unattributedCount / verifiedApplications);
    diagnostics.push({
      id: "missing_resume_attribution",
      severity: missingRate >= 0.8 ? "critical" : "warn",
      category: "attribution",
      message: `${pct(missingRate)} of applications (${unattributedCount}/${verifiedApplications}) lack resume_used attribution — enable capture.`,
      evidence: { unattributedCount, verifiedApplications, missingRate },
    });
  }

  if (verifiedApplications >= 5 && tailoredCount === 0) {
    diagnostics.push({
      id: "zero_tailored_resumes",
      severity: "warn",
      category: "tailoring",
      message: `0 of ${verifiedApplications} applications used a tailored resume — enable resume tailoring on eligible roles.`,
      evidence: { tailoredCount, verifiedApplications },
    });
  }

  for (const alert of alerts) {
    diagnostics.push({
      id: `channel_drift_${alert.code}_${alert.platformFamily.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
      severity: alert.severity,
      category: "channel_mix",
      message: alert.message,
      evidence: {
        platformFamily: alert.platformFamily,
        recentCount: alert.recentCount,
        recentShare: alert.recentShare,
        baselineShare: alert.baselineShare,
        queuedCount: alert.queuedCount,
      },
    });
  }

  const winningTrack = byRoleTrackAll.find((b) => b.trackStatus === "winning");
  const zeroYieldTracks = byRoleTrackAll
    .filter((b) => b.trackStatus === "over_invested_zero_yield")
    .sort((a, b) => b.matureN - a.matureN);
  if (winningTrack && zeroYieldTracks.length > 0) {
    const worst = zeroYieldTracks[0]!;
    diagnostics.push({
      id: "role_track_conversion_gap",
      severity: "info",
      category: "role_track",
      message: `${winningTrack.key} converts at ${pct(winningTrack.positiveRate)} (${winningTrack.positiveStage}/${winningTrack.n}) vs ${worst.key} at 0% (${worst.matureN} mature apps).`,
      evidence: {
        winningTrack: winningTrack.key,
        winningPositiveRate: winningTrack.positiveRate,
        winningN: winningTrack.n,
        zeroYieldTrack: worst.key,
        zeroYieldMatureN: worst.matureN,
      },
    });
  } else if (zeroYieldTracks.length > 0) {
    const worst = zeroYieldTracks[0]!;
    diagnostics.push({
      id: "role_track_zero_yield",
      severity: "warn",
      category: "role_track",
      message: `${worst.key} has 0 positive outcomes across ${worst.matureN} mature applications.`,
      evidence: { zeroYieldTrack: worst.key, zeroYieldMatureN: worst.matureN },
    });
  }

  if (verifiedApplications > 0 && approachUnsetCount / verifiedApplications >= 0.5) {
    diagnostics.push({
      id: "missing_approach",
      severity: "warn",
      category: "approach",
      message: `${approachUnsetCount}/${verifiedApplications} applications have no approach — run backfill_application_approach.`,
      evidence: { approachUnsetCount, verifiedApplications },
    });
  }
  const directBucket = byApproachAll.find((b) => b.key === "direct_outreach");
  const plainBucket = byApproachAll.find((b) => b.key === "platform_apply");
  if (directBucket && plainBucket && directBucket.n >= 5 && plainBucket.n >= 5) {
    diagnostics.push({
      id: "approach_conversion_gap",
      severity: "info",
      category: "approach",
      message: `Direct outreach reaches a positive stage at ${pct(directBucket.positiveRate)} (${directBucket.positiveStage}/${directBucket.n}) vs plain platform apply at ${pct(plainBucket.positiveRate)} (${plainBucket.positiveStage}/${plainBucket.n}).`,
      evidence: {
        directN: directBucket.n,
        directPositive: directBucket.positiveStage,
        directPositiveRate: directBucket.positiveRate,
        platformApplyN: plainBucket.n,
        platformApplyPositive: plainBucket.positiveStage,
        platformApplyPositiveRate: plainBucket.positiveRate,
      },
    });
  }

  if (verifiedApplications > 0 && pulledOrRepostedRate >= 0.15) {
    diagnostics.push({
      id: "high_repost_or_pulled_exposure",
      severity: pulledOrRepostedRate >= 0.3 ? "warn" : "info",
      category: "market_quality",
      message: `${pct(pulledOrRepostedRate)} of applications (${pulledOrRepostedCount}/${verifiedApplications}) hit reposted or pulled listings.`,
      evidence: {
        pulledOrRepostedCount,
        repostedCount,
        rolePulledCount,
        verifiedApplications,
        pulledOrRepostedRate,
      },
    });
  }

  return {
    generatedAt,
    windowDays,
    maturityDays,
    kpis: {
      verifiedApplications,
      datedApplications: verifiedApplications - undatedCount,
      undatedApplications: undatedCount,
      matureApplications,
      inFlightApplications,
      viewedCount,
      positiveStageCount,
      interviewRoundCount: interviewRoundKeys.size,
      rejectedCount,
      withdrawnCount,
      rolePulledCount,
      silentExpiredCount,
      positiveRate: verifiedApplications > 0 ? round4(positiveStageCount / verifiedApplications) : 0,
      maturePositiveRate: matureApplications > 0 ? round4(positiveStageCount / matureApplications) : null,
      rejectionRate: verifiedApplications > 0 ? round4(rejectedCount / verifiedApplications) : 0,
      silentExpiredRate: matureApplications > 0 ? round4(silentExpiredCount / matureApplications) : null,
      queuedTotal,
      resumeAttributionCoverage: {
        attributedCount,
        unattributedCount,
        coverageRate,
      },
      tailoredCount,
      approachCoverage: {
        setCount: verifiedApplications - approachUnsetCount,
        recordedCount: approachRecordedCount,
        unsetCount: approachUnsetCount,
      },
      repostExposure: {
        repostedCount,
        pulledCount: rolePulledCount,
        pulledOrRepostedCount,
        pulledOrRepostedRate,
      },
    },
    timeSeries: {
      monthly,
      daily,
      undatedCount,
    },
    estimatedCohorts: {
      included: includeEstimatedCohorts,
      cohorts,
      verifiedRelayedTotal,
      estimatedMinTotal,
      estimatedMaxTotal,
    },
    channelMixDrift: {
      recentWindowDays,
      baselineWindowDays,
      recent: {
        total: recentTotal,
        byPlatform: recentCounts,
        shareByPlatform: recentShare,
      },
      baseline: {
        total: baselineTotal,
        byPlatform: baselineCounts,
        shareByPlatform: baselineShare,
      },
      queuedByPlatform,
      alerts,
    },
    attribution,
    diagnostics,
  };
}
