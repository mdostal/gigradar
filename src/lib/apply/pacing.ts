// Multi-run apply pacing, reserve-buffer math, and pre-apply rescoring &
// low-fit eviction for GigRadar.
//
// Why this exists:
// - Platforms like LinkedIn Easy Apply enforce a daily submission cap (observed
//   empirically at ~34-35/day resetting at 00:00 UTC). Dumping the entire day's
//   budget in one morning sweep burns quota on yesterday's leftovers while fresh
//   high-fit roles that open mid-day close at 100 applicants before the next day.
// - Spreading applications across 4 daily crawl -> rescore -> apply slots (with
//   a light safety buffer and configurable carryover) concentrates scarce daily
//   quota on the highest-fit, freshest openings and naturally evicts stale or
//   low-fit roles from the repeat apply queue.
//
// Every knob lives under `Config.apply` (`rateLimits`, `pacing`, `ranking`);
// the constants exported here are the defaults when fields are omitted.
import { annualPostedPay } from "../daily/brief.js";
import { effectiveAnnualPostedPay } from "../matching/posted-pay.js";
import { computeMatchBand, resolveNearBandTolerancePct } from "../matching/match-band.js";
import { firstWholeWordMatch, recheckedTier } from "../matching/tiering.js";
import { groupRoleTier, needsExperience } from "../matching/role-tier.js";
import type { ExperienceLookup } from "../matching/duty-fit.js";
import { experienceLookup } from "../career-graph/duty-experience.js";
import { reviveEvictedApplyItems } from "../store/apply-queue.js";
import { setMatchBand } from "../store/gigs.js";
import {
  getDb,
  getDraft,
  getGig,
  listApplyQueue,
  platformSubmissionTimes,
  setTier,
  withTransaction,
  type DbOption,
  type StoredApplyQueueItem,
  type StoredGig,
} from "../store/index.js";
import type {
  ApplyPacingConfig,
  ApplyRankingConfig,
  Config,
  GroupConfig,
  MatchBand,
  PlatformRateLimit,
  Tier,
} from "../types.js";
import { hasPrivatePayFloor, privatePayPriority } from "./pay.js";
import { levelPosition } from "./queue-ranking.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Empirical LinkedIn Easy Apply default: observed hard cap is ~34-35/UTC day
 * (resets at 00:00 UTC). Keeping 3 reserve slots yields 32 automated applies/day
 * (= 8 per run across 4 daily runs) while preserving headroom for urgent drops.
 */
export const DEFAULT_LINKEDIN_EASY_APPLY_LIMIT: Readonly<Required<PlatformRateLimit>> = {
  perDay: 35,
  reserveBuffer: 3,
  resetWindow: "utc-day",
};

type SlotSchedule = Required<Omit<ApplyPacingConfig, "dailyTarget" | "levelCeilings">>;

/** Default 4x/day paced schedule spanning the US workday prior to LinkedIn's 00:00 UTC reset. */
export const DEFAULT_APPLY_PACING: Readonly<SlotSchedule> = {
  runsPerDay: 4,
  spreadAcrossRuns: true,
  carryoverUnused: true,
  runAfterScan: true,
  slotTimes: ["08:00", "11:00", "14:00", "17:00"],
};

/** Default pre-apply rescoring, freshness boost, staleness decay, and low-fit eviction settings. */
export const DEFAULT_APPLY_RANKING: Readonly<Required<ApplyRankingConfig>> = {
  rescoreBeforeApply: true,
  freshnessBoostHours: 12,
  fitWeight: 0.45,
  payWeight: 0.30,
  freshnessWeight: 0.25,
  payAnchorAnnual: 400_000,
  staleDecayAfterDays: 3,
  evictAfterDays: 7,
  minFitScore: 0.35,
  evictRedAndOutOfBand: true,
};

/**
 * Built-in daily platform limits when `Config.apply.rateLimits` sets none for
 * that platform. Any config entry for a platform replaces its default.
 */
export const DEFAULT_PLATFORM_RATE_LIMITS: Readonly<Record<string, PlatformRateLimit>> = {
  "linkedin-easy-apply": { ...DEFAULT_LINKEDIN_EASY_APPLY_LIMIT },
};

export type ApplyPolicyConfig = Partial<Pick<Config, "apply" | "groups" | "sources" | "profile">>;

export interface ResolvedPlatformRateLimit {
  /** Hard daily limit configured (or built-in default). */
  perDay: number;
  /** Safety buffer kept in reserve out of `perDay`. */
  reserveBuffer: number;
  /** Automated daily cap after reserving `reserveBuffer`: `Math.max(0, perDay - reserveBuffer)`. */
  effectivePerDay: number;
  resetWindow: "rolling-24h" | "utc-day";
}

export interface PlatformSlotBudget {
  platform: string;
  /** Hard daily limit, or null when uncapped. */
  hardDailyCap: number | null;
  /** Safety buffer held back from the hard cap, or null when uncapped. */
  reserveBuffer: number | null;
  /** Effective daily automated cap (`hardDailyCap - reserveBuffer`), or null when uncapped. */
  effectiveDailyCap: number | null;
  resetWindow: "rolling-24h" | "utc-day" | null;
  usedToday: number;
  remainingToday: number | null;
  runsPerDay: number;
  /** 1-based slot index within the local day (`1..runsPerDay`). */
  slotIndex: number;
  /** Even base slice per run (`ceil(effectiveDailyCap / runsPerDay)`), or null when uncapped. */
  basePerSlot: number | null;
  /** Cumulative target through `slotIndex`, or null when uncapped. */
  cumulativeTarget: number | null;
  /** Applications this slot should submit (respecting carryover & remaining daily cap), or null when uncapped. */
  slotBudget: number | null;
}

export interface QueueEviction {
  id: number;
  gigKey: string;
  platform: string;
  reason: string;
}

export interface RescoreQueueReport {
  rescored: number;
  updated: number;
  evicted: QueueEviction[];
  /** Rows evicted earlier that are back in the queue, on any platform. */
  revived: number;
}

function iso(value: string | undefined): string {
  return (value === undefined ? new Date() : new Date(value)).toISOString();
}

function sortedUniqueSlotTimes(times: readonly string[] | undefined): string[] {
  const source = times && times.length > 0 ? times : DEFAULT_APPLY_PACING.slotTimes;
  return [...new Set(source)].sort();
}

export function resolveApplyPacing(config: ApplyPolicyConfig | undefined): SlotSchedule {
  const configured = config?.apply?.pacing;
  const slotTimes = sortedUniqueSlotTimes(configured?.slotTimes);
  const runsPerDay = Math.min(12, Math.max(1, Math.floor(configured?.runsPerDay ?? (configured?.slotTimes ? slotTimes.length : DEFAULT_APPLY_PACING.runsPerDay))));
  return {
    runsPerDay,
    spreadAcrossRuns: configured?.spreadAcrossRuns ?? DEFAULT_APPLY_PACING.spreadAcrossRuns,
    carryoverUnused: configured?.carryoverUnused ?? DEFAULT_APPLY_PACING.carryoverUnused,
    runAfterScan: configured?.runAfterScan ?? DEFAULT_APPLY_PACING.runAfterScan,
    slotTimes,
  };
}

/** Whether a job with no posted pay ranks on the rest of its fit (`apply.unknownPay`, default `neutral`). */
export function unknownPayNeutral(config: ApplyPolicyConfig | undefined): boolean {
  return (config?.apply?.unknownPay ?? "neutral") === "neutral";
}

export function resolveApplyRanking(config: ApplyPolicyConfig | undefined): Required<ApplyRankingConfig> {
  const configured = config?.apply?.ranking;
  return {
    rescoreBeforeApply: configured?.rescoreBeforeApply ?? DEFAULT_APPLY_RANKING.rescoreBeforeApply,
    freshnessBoostHours: configured?.freshnessBoostHours ?? DEFAULT_APPLY_RANKING.freshnessBoostHours,
    fitWeight: configured?.fitWeight ?? DEFAULT_APPLY_RANKING.fitWeight,
    payWeight: configured?.payWeight ?? DEFAULT_APPLY_RANKING.payWeight,
    freshnessWeight: configured?.freshnessWeight ?? DEFAULT_APPLY_RANKING.freshnessWeight,
    payAnchorAnnual: configured?.payAnchorAnnual ?? DEFAULT_APPLY_RANKING.payAnchorAnnual,
    staleDecayAfterDays: configured?.staleDecayAfterDays ?? DEFAULT_APPLY_RANKING.staleDecayAfterDays,
    evictAfterDays: configured?.evictAfterDays ?? DEFAULT_APPLY_RANKING.evictAfterDays,
    minFitScore: configured?.minFitScore ?? DEFAULT_APPLY_RANKING.minFitScore,
    evictRedAndOutOfBand: configured?.evictRedAndOutOfBand ?? DEFAULT_APPLY_RANKING.evictRedAndOutOfBand,
  };
}

/**
 * Resolves a platform's configured or built-in rate limit, including safety
 * buffer and reset window. Returns null when the platform is uncapped.
 */
export function resolvePlatformRateLimit(platform: string, config: ApplyPolicyConfig): ResolvedPlatformRateLimit | null {
  const limits = config.apply?.rateLimits;
  const raw =
    limits && Object.hasOwn(limits, platform)
      ? limits[platform]!
      : Object.hasOwn(DEFAULT_PLATFORM_RATE_LIMITS, platform)
        ? DEFAULT_PLATFORM_RATE_LIMITS[platform]!
        : null;
  if (!raw) return null;
  const reserveBuffer = Math.max(0, Math.floor(raw.reserveBuffer ?? 0));
  const perDay = Math.max(0, Math.floor(raw.perDay));
  return {
    perDay,
    reserveBuffer,
    effectivePerDay: Math.max(0, perDay - reserveBuffer),
    resetWindow: raw.resetWindow ?? "rolling-24h",
  };
}

/** Start of the counting window for `platformSubmissionTimes()` (strict `>` comparison). */
export function windowStartIso(nowIso: string, resetWindow: "rolling-24h" | "utc-day"): string {
  const nowMs = Date.parse(nowIso);
  if (resetWindow === "utc-day") {
    const utcDayStart = Date.UTC(
      new Date(nowMs).getUTCFullYear(),
      new Date(nowMs).getUTCMonth(),
      new Date(nowMs).getUTCDate(),
      0,
      0,
      0,
      0,
    );
    // platformSubmissionTimes uses strict `>`, so subtract 1ms to include 00:00:00.000Z.
    return new Date(utcDayStart - 1).toISOString();
  }
  return new Date(nowMs - DAY_MS).toISOString();
}

/** Next time a UTC-day platform cap resets (00:00:00.000Z of the next UTC day). */
export function nextUtcDayResetIso(nowIso: string): string {
  const d = new Date(Date.parse(nowIso));
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0)).toISOString();
}

function localTimeHHmm(nowIso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(nowIso));
  } catch {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(nowIso));
  }
}

/**
 * Determines which 1-based daily slot (`1..runsPerDay`) `nowIso` falls into in
 * `timezone`. Before slot 1 starts, returns `1` so an early run still gets a
 * slot-1 paced slice rather than 0.
 */
export function resolveSlotIndex(nowIso: string, timezone: string, pacing: SlotSchedule): number {
  const { runsPerDay, slotTimes } = pacing;
  if (runsPerDay <= 1) return 1;
  const hhmm = localTimeHHmm(nowIso, timezone);
  if (slotTimes.length >= runsPerDay) {
    const active = slotTimes.slice(0, runsPerDay);
    let idx = 0;
    for (const t of active) {
      if (hhmm >= t) idx += 1;
    }
    return Math.min(runsPerDay, Math.max(1, idx));
  }
  const [hourStr, minStr] = hhmm.split(":");
  const minutesOfDay = Number(hourStr) * 60 + Number(minStr);
  const slotMinutes = (24 * 60) / runsPerDay;
  return Math.min(runsPerDay, Math.max(1, Math.floor(minutesOfDay / slotMinutes) + 1));
}

/**
 * Computes this slot's paced application budget for `platform`, honoring the
 * hard daily cap, safety reserve buffer, reset window, slot index, and
 * unused-budget carryover.
 */
export function computeSlotBudget(
  input: { platform: string; config: ApplyPolicyConfig; now?: string; timezone?: string; slotIndex?: number },
  opts: DbOption = {},
): PlatformSlotBudget {
  const now = iso(input.now);
  const timezone = input.timezone ?? input.config.profile?.timezone ?? "UTC";
  const pacing = resolveApplyPacing(input.config);
  const limit = resolvePlatformRateLimit(input.platform, input.config);
  const slotIndex =
    input.slotIndex !== undefined
      ? Math.min(pacing.runsPerDay, Math.max(1, Math.floor(input.slotIndex)))
      : resolveSlotIndex(now, timezone, pacing);

  if (!limit) {
    return {
      platform: input.platform,
      hardDailyCap: null,
      reserveBuffer: null,
      effectiveDailyCap: null,
      resetWindow: null,
      usedToday: 0,
      remainingToday: null,
      runsPerDay: pacing.runsPerDay,
      slotIndex,
      basePerSlot: null,
      cumulativeTarget: null,
      slotBudget: null,
    };
  }

  const usedToday = platformSubmissionTimes(input.platform, windowStartIso(now, limit.resetWindow), opts).length;
  const remainingToday = Math.max(0, limit.effectivePerDay - usedToday);
  const basePerSlot = Math.ceil(limit.effectivePerDay / pacing.runsPerDay);
  const cumulativeTarget = pacing.spreadAcrossRuns
    ? Math.round((limit.effectivePerDay * slotIndex) / pacing.runsPerDay)
    : limit.effectivePerDay;

  let slotBudget: number;
  if (!pacing.spreadAcrossRuns) {
    slotBudget = remainingToday;
  } else if (pacing.carryoverUnused) {
    slotBudget = Math.min(remainingToday, Math.max(0, cumulativeTarget - usedToday));
  } else {
    slotBudget = Math.min(remainingToday, basePerSlot);
  }

  return {
    platform: input.platform,
    hardDailyCap: limit.perDay,
    reserveBuffer: limit.reserveBuffer,
    effectiveDailyCap: limit.effectivePerDay,
    resetWindow: limit.resetWindow,
    usedToday,
    remainingToday,
    runsPerDay: pacing.runsPerDay,
    slotIndex,
    basePerSlot,
    cumulativeTarget,
    slotBudget,
  };
}

function bestGroupFit(gig: StoredGig): number | null {
  const scores = gig.matchedGroupScores ? Object.values(gig.matchedGroupScores).filter((n) => Number.isFinite(n)) : [];
  if (scores.length > 0) return Math.min(1, Math.max(0, Math.max(...scores)));
  if (typeof gig.matchScore === "number" && Number.isFinite(gig.matchScore)) {
    return Math.min(1, Math.max(0, gig.matchScore));
  }
  return null;
}

export function bestGroupTier(gig: StoredGig): Tier | null {
  const tiers = gig.matchedGroupTiers ? Object.values(gig.matchedGroupTiers) : [];
  if (tiers.includes("green")) return "green";
  if (tiers.includes("yellow")) return "yellow";
  if (tiers.includes("red")) return "red";
  return gig.tier ?? null;
}

function bestGroupBand(gig: StoredGig): MatchBand | null {
  const bands = gig.matchedGroupBands ? Object.values(gig.matchedGroupBands) : [];
  if (bands.includes("in-band")) return "in-band";
  if (bands.includes("near-band")) return "near-band";
  if (bands.includes("out-of-band")) return "out-of-band";
  return gig.matchBand ?? null;
}

/**
 * Computes a composite priority score for one queued apply candidate so
 * fresh, best-fit, high-pay listings jump to the front and stale or weak
 * listings sink toward the back.
 */
export function scoreQueueCandidate(
  item: Pick<StoredApplyQueueItem, "payTop" | "hasDraft" | "createdAt" | "needsCheck">,
  gig: StoredGig | undefined,
  config: ApplyPolicyConfig,
  nowMs: number,
): number {
  if (item.needsCheck) return 1000;
  const ranking = resolveApplyRanking(config);

  const rawFloorPriority = gig ? privatePayPriority(gig, config) : 0;
  if (rawFloorPriority < 0) return -1000;

  // Drafts already prepared stay prioritized above raw unprepped queue items.
  const draftBonus = item.hasDraft ? 10 : 0;

  // 1. Fit component (0..1)
  const numericFit = gig ? bestGroupFit(gig) : null;
  const tier = gig ? bestGroupTier(gig) : null;
  const band = gig ? bestGroupBand(gig) : null;
  let fitPart = numericFit ?? (tier === "green" ? 0.85 : tier === "yellow" ? 0.45 : tier === "red" ? 0 : 0.5);
  if (band === "in-band") fitPart = Math.min(1, fitPart + 0.1);
  else if (band === "out-of-band") fitPart = Math.max(0, fitPart - 0.3);

  // 2. Pay component (0..1)
  const annualPay = gig?.rate ? annualPostedPay(gig.rate) : item.payTop ?? undefined;
  const payKnown = annualPay !== undefined && annualPay > 0;
  const payPart = payKnown ? Math.min(1, annualPay / ranking.payAnchorAnnual) : 0;
  // Owner decision (#657): unknown pay never lowers a job. It is ranked on the
  // rest of its fit, and under a private floor it stands with the jobs that
  // clear it, so a right-fit role with no posted pay leads the same role at a
  // known low rate. A posted figure below every floor is still excluded above.
  // `apply.unknownPay: "lowest"` keeps the earlier ranking: unknown pay counts as zero (#749).
  const neutralUnknown = unknownPayNeutral(config) && !payKnown;
  const floorPriority = neutralUnknown && rawFloorPriority === 0 && gig && hasPrivatePayFloor(gig, config) ? 1 : rawFloorPriority;

  // 3. Freshness component + staleness decay
  const refTimeStr = gig?.postedAt ?? gig?.firstSeen ?? item.createdAt;
  const refMs = Date.parse(refTimeStr);
  const ageHours = Number.isFinite(refMs) ? Math.max(0, (nowMs - refMs) / HOUR_MS) : 0;
  const ageDays = ageHours / 24;

  let freshnessPart = 0;
  if (ranking.freshnessBoostHours > 0 && ageHours <= ranking.freshnessBoostHours) {
    freshnessPart = 1;
  } else if (ranking.staleDecayAfterDays > 0 && ageDays < ranking.staleDecayAfterDays) {
    const spanHours = Math.max(1, ranking.staleDecayAfterDays * 24 - ranking.freshnessBoostHours);
    freshnessPart = Math.max(0, 1 - (ageHours - ranking.freshnessBoostHours) / spanHours);
  }
  const stalePenalty =
    ageDays > ranking.staleDecayAfterDays
      ? Math.min(0.35, (ageDays - ranking.staleDecayAfterDays) * 0.05)
      : 0;

  // Unknown pay is left out of the average rather than counted as zero, unless the owner chose `lowest`.
  const payWeight = neutralUnknown ? 0 : ranking.payWeight;
  const weightSum = ranking.fitWeight + payWeight + ranking.freshnessWeight;
  const weighted =
    weightSum > 0
      ? (ranking.fitWeight * fitPart + payWeight * payPart + ranking.freshnessWeight * freshnessPart) / weightSum
      : fitPart;

  // Floor priority (1 for above the private floor, or unknown pay under one) outranks the draft bonus.
  return floorPriority * 100 + draftBonus + weighted - stalePenalty;
}

export function resolveScopedGroups(gig: StoredGig, config: ApplyPolicyConfig): GroupConfig[] {
  const groups = config.groups ?? [];
  if (groups.length === 0) return [];
  const source = config.sources?.find((s) => s.id === gig.sourceId);
  const scopedGroupIds = source?.groupIds ?? groups.map((g) => g.id);
  return groups.filter((g) => scopedGroupIds.includes(g.id));
}

/** Works out a stored gig's tier (keyword groups) and bands again from the current config. Writes nothing. */
export function recheckStoredMatch(gig: StoredGig, config: ApplyPolicyConfig, experience?: ExperienceLookup): StoredGig {
  const scopedGroups = resolveScopedGroups(gig, config);
  const primaryGroup = scopedGroups[0];
  if (!primaryGroup) return gig;
  const refreshed = { ...gig };

  if (!primaryGroup.tierScoring || primaryGroup.tierScoring.kind === "keyword") {
    // adjacent-role-fit (PANT-4309): a group judged on duties re-checks on duties too.
    const lookup = experience ?? (needsExperience([primaryGroup]) ? experienceLookup() : undefined);
    refreshed.tier = recheckedTier(gig.description, gig.tier, groupRoleTier(gig, primaryGroup, lookup).tier);
  }

  const groupBands: Record<string, MatchBand> = {};
  for (const group of scopedGroups) {
    groupBands[group.id] = computeMatchBand(gig, group.needs.engagementProfiles, resolveNearBandTolerancePct(group)).band;
  }
  const flatBand = groupBands[primaryGroup.id]!;
  if (flatBand !== gig.matchBand || JSON.stringify(groupBands) !== JSON.stringify(gig.matchedGroupBands ?? {})) {
    refreshed.matchBand = flatBand;
    refreshed.matchedGroupBands = groupBands;
  }
  return refreshed;
}

/** recheckStoredMatch(), and stores what changed. */
export function refreshStoredMatch(gig: StoredGig, config: ApplyPolicyConfig, db: NonNullable<DbOption["db"]>, experience?: ExperienceLookup): StoredGig {
  const refreshed = recheckStoredMatch(gig, config, experience ?? (needsExperience(resolveScopedGroups(gig, config).slice(0, 1)) ? experienceLookup({ db }) : undefined));
  if (refreshed.tier && refreshed.tier !== gig.tier) setTier(gig.key, refreshed.tier, { db });
  // A new object only when the bands changed.
  if (refreshed.matchedGroupBands !== gig.matchedGroupBands) setMatchBand(gig.key, refreshed.matchBand!, refreshed.matchedGroupBands!, { db });
  return refreshed;
}

/** The note on a queue row that stays although its title has a red word. */
export const KEPT_RED_NOTE = "kept: red title word, but a core title or keyword also matches";

/** The eviction note for a red title word, or for any red tier outside a level. */
export const RED_EVICTION = "evicted before apply: gig re-tiered red against current criteria";

/**
 * What a red tier does to a waiting gig, or null when it does nothing. In a
 * level only a red title word counts, and not when a core title or keyword of
 * the gig's own groups also matches. Without such a word red comes from a low
 * score, and a low score never takes a gig in a level out.
 */
function redVerdict(gig: StoredGig, config: ApplyPolicyConfig): "evict" | "keep" | null {
  if (!resolveApplyRanking(config).evictRedAndOutOfBand || bestGroupTier(gig) !== "red") return null;
  if (levelPosition(gig, config).slot !== "level") return "evict";
  const matched = (config.groups ?? []).filter((g) => gig.matchedGroupIds?.includes(g.id));
  // No match stored, or only groups that are gone: judge by the groups of its source.
  const groups = matched.length ? matched : resolveScopedGroups(gig, config);
  const areas = groups.flatMap(({ roleArea }) => roleArea ?? []);
  if (!areas.some((area) => firstWholeWordMatch(gig.title, area.redKeywords))) return null;
  return areas.some((area) => firstWholeWordMatch(gig.title, area.coreTitles) ?? firstWholeWordMatch(`${gig.title} ${gig.description ?? ""}`, area.keywords))
    ? "keep" : "evict";
}

/** A gig in a level that stays although its title has a red word. */
export function keptDespiteRed(gig: StoredGig, config: ApplyPolicyConfig): boolean {
  return redVerdict(gig, config) === "keep";
}

/**
 * Why cleanup takes a waiting row out of the queue, or null when it stays.
 * reviveEvictedApplyItems() asks the same, so a row never comes back only to
 * be evicted again.
 */
export function queueEvictionReason(
  gig: StoredGig,
  row: Pick<StoredApplyQueueItem, "createdAt" | "hasDraft">,
  config: ApplyPolicyConfig,
  nowMs: number,
): string | null {
  if (gig.status !== "new") return `evicted before apply: gig status is "${gig.status}"`;
  if (gig.unavailableSince) return `evicted before apply: listing marked unavailable since ${gig.unavailableSince}`;
  if (privatePayPriority(gig, config) < 0) return "evicted before apply: posted pay is below configured floor";
  if (row.hasDraft) return null;

  const ranking = resolveApplyRanking(config);
  const fit = bestGroupFit(gig);
  const queueAgeDays = Math.max(0, (nowMs - Date.parse(row.createdAt)) / DAY_MS);
  if (redVerdict(gig, config) === "evict") {
    return RED_EVICTION;
  }
  if (ranking.evictRedAndOutOfBand && bestGroupBand(gig) === "out-of-band" && gig.priorityLevel == null) {
    return "evicted before apply: gig rate is out-of-band";
  }
  // The owner's level says the gig is wanted: neither a low score nor its age takes it out.
  const { slot } = levelPosition(gig, config);
  if (slot === "level") return null;
  if (fit !== null && fit < ranking.minFitScore) {
    return `evicted before apply: fit score ${fit.toFixed(2)} is below minFitScore ${ranking.minFitScore.toFixed(2)}`;
  }
  // A good gig is not lost because its pay is not posted: its place is near the end, so it waits longest.
  if (slot === "none" && queueAgeDays >= ranking.evictAfterDays && (fit === null || fit < 0.75)) {
    return `evicted before apply: stale in queue for ${Math.floor(queueAgeDays)}d (limit ${ranking.evictAfterDays}d)`;
  }
  return null;
}

/**
 * Re-evaluates every waiting (`queued` / `deferred`) item in `apply_queue`
 * against the latest gig state and config, refreshes its `pay_top`/`has_draft`,
 * re-tiers/re-bands its gig where applicable, and evicts (parks as `skipped`)
 * stale, closed, below-floor, red-tier, out-of-band, or low-fit items so they
 * stop clogging repeat apply runs. A gig in a level is not evicted for low fit
 * or age, nor for a red title word when a core title or keyword also matches.
 * A gig in the "pay not posted" position is not evicted for age.
 * Rows evicted earlier whose gig now has a position go back to `queued`.
 */
export function rescoreAndPruneApplyQueue(
  config: ApplyPolicyConfig,
  opts: DbOption & { now?: string; platform?: string } = {},
): RescoreQueueReport {
  const db = opts.db ?? getDb();
  const nowIso = iso(opts.now);
  const nowMs = Date.parse(nowIso);
  const evicted: QueueEviction[] = [];
  let rescored = 0;
  let updated = 0;
  let revived = 0;

  withTransaction(db, () => {
    const items = listApplyQueue(
      { state: ["queued", "deferred"], ...(opts.platform ? { platform: opts.platform } : {}) },
      { db },
    );
    const updateQueueMeta = db.prepare(
      "UPDATE apply_queue SET pay_top = ?, has_draft = ?, updated_at = ? WHERE id = ?",
    );
    const evictQueueItem = db.prepare(
      "UPDATE apply_queue SET state = 'parked', last_status = 'skipped', last_note = ?, not_before = NULL, updated_at = ? WHERE id = ?",
    );

    const setNote = db.prepare("UPDATE apply_queue SET last_note = ?, updated_at = ? WHERE id = ?");

    for (const item of items) {
      if (item.needsCheck) continue;
      rescored += 1;

      const gig = getGig(item.gigKey, { db });
      if (!gig) continue;

      const refreshedGig = refreshStoredMatch(gig, config, db);

      // Sync queue row's pay_top and has_draft from the latest gig/draft records.
      const latestDraft = getDraft(item.gigKey, { db }) !== undefined;
      // pay_top is yearly, as at enqueue. A gig with no posted rate keeps the stored figure.
      const hasRate = (refreshedGig.rate?.max ?? refreshedGig.rate?.min) !== undefined;
      const latestPayTop = hasRate ? effectiveAnnualPostedPay(refreshedGig) : item.payTop;
      if (latestDraft !== item.hasDraft || latestPayTop !== item.payTop) {
        updateQueueMeta.run(latestPayTop, latestDraft ? 1 : 0, nowIso, item.id);
        updated += 1;
      }

      // Decide whether this queued item should be evicted from repeat apply.
      const evictReason = queueEvictionReason(refreshedGig, { createdAt: item.createdAt, hasDraft: latestDraft }, config, nowMs);
      if (evictReason) {
        evictQueueItem.run(evictReason, nowIso, item.id);
        evicted.push({ id: item.id, gigKey: item.gigKey, platform: item.platform, reason: evictReason });
      } else if (keptDespiteRed(refreshedGig, config)) {
        // The note of a row that waits for a date says why it waits.
        if (item.lastNote !== KEPT_RED_NOTE && !(item.notBefore && item.notBefore > nowIso)) setNote.run(KEPT_RED_NOTE, nowIso, item.id);
      } else if (item.lastNote === KEPT_RED_NOTE) {
        setNote.run(null, nowIso, item.id);
      }
    }
    revived = reviveEvictedApplyItems(config, { db, now: nowIso }).length;
  });

  return { rescored, updated, evicted, revived };
}
