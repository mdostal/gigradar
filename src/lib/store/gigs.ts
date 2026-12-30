// The complete public API for reading/writing gigs. Nothing outside
// src/lib/store should ever need to write raw SQL against this database —
// if a caller needs a new query shape, add a function here instead of
// reaching for getDb() + prepare() elsewhere.
import { assignPriorityLevel, type PriorityAssignment } from "../matching/priority-level.js";
import { raiseIssue } from "../notify/issues.js";
import { sameCompanyRole } from "../apply/dedupe.js";
import { JOB_BOARD_SOURCE_IDS, listingIdsOf as boardListingIdsOf } from "./listing-identity.js";
import { resolveJobUrl } from "../apply/job-url.js";
import { getSource } from "../sources/source.js";
import type { DatabaseSync } from "node:sqlite";
import { finishReservation } from "./reservation-state.js";
import { refreshQueuePay } from "./queue-pay.js";
import { reviveReopenedApplyItem } from "./queue-revive.js";
import { effectiveAnnualPostedPay } from "../matching/posted-pay.js";
import { matchGroups, type GroupMatchResult } from "../matching/group-match.js";
import { assignRankBucket } from "../matching/rank-bucket.js";
import { recheckedTier } from "../matching/tiering.js";
import { needsExperience } from "../matching/role-tier.js";
import type { ExperienceLookup } from "../matching/duty-fit.js";
import { experienceLookup } from "../career-graph/duty-experience.js";
import { detectCompAnomaly, flagCompAnomaly } from "../matching/comp-detection.js";
import type { Config, CompAnomaly, Gig, GigAssessmentKind, RankBucketAssignment } from "../types.js";
import { parseHowToApply } from "../local-openings/how-to-apply.js";
import type { GigAssessment } from "../apply/assess.js";
import { getDb, withTransaction } from "./db.js";
import { currentStage, gigStatusForStage, recordUndatedApplication, stageBeforeScanExpiry, syncStageFromGigStatus, syncStageFromOutcome, writeStage, type StageChangeMeta, type StageSource } from "./application-stages.js";
import type { GigFilter, GigStatus, OutcomeReason, ScanSummary, SourceScanBatch, StoredGig } from "./types.js";

/** The store's primary key for a gig: stable across re-scans and sources. */
export function gigKey(sourceId: string, externalId: string): string {
  return `${sourceId}:${externalId}`;
}

interface GigRow {
  key: string;
  source_id: string;
  external_id: string;
  title: string;
  company: string | null;
  url: string;
  comp_anomaly: string | null;
  rate_min: number | null;
  rate_max: number | null;
  rate_unit: string | null;
  weekly_hours: number | null;
  remote: number | null;
  contract_to_hire: number | null;
  employment_type: string | null;
  stage: string | null;
  posted_at: string | null;
  description: string | null;
  raw: string | null;
  tier: string | null;
  matched_profile_ids: string | null;
  matched_group_ids: string | null;
  matched_group_tiers: string | null;
  ai_flags: string | null;
  match_score: number | null;
  matched_group_scores: string | null;
  matched_group_bands: string | null;
  match_band: string | null;
  matched_group_profile_ids: string | null;
  matched_rank_buckets: string | null;
  rank_bucket: string | null;
  priority_level: string | null;
  priority_reasons: string | null;
  closes_at: string | null;
  apply_url: string | null;
  location: string | null;
  paywalled: number | null;
  visible_browser_only: number | null;
  how_to_apply: string | null;
  board_match_score: number | null;
  board_match_source: string | null;
  assessment: string | null;
  status: string;
  outcome_reason: string | null;
  outcome_source: StoredGig["outcomeSource"];
  outcome_note: string | null;
  first_seen: string;
  last_seen: string;
  unavailable_since: string | null;
  reappeared_at: string | null;
  closed_as: string | null;
  page_read_at: string | null;
}

type PriorityDecision = PriorityAssignment & { source: "manual" | "rule" };

function readPriority(row: Pick<GigRow, "priority_reasons" | "key">, db: DatabaseSync, readOnly = false) {
  if (row.priority_reasons == null) return;
  try {
    const data = JSON.parse(row.priority_reasons);
    if ((data.source === "manual" || data.source === "rule") && Array.isArray(data.reasons)
        && data.reasons.every((r: unknown) => typeof r === "string")) {
      return data as Omit<PriorityDecision, "levelId">;
    }
  } catch {
    // Treat invalid JSON and invalid shapes alike. Never include the raw text.
  }
  if (readOnly) return;
  void raiseIssue({
    severity: "warning", source: "priority:" + row.key, title: "Unreadable priority reasons",
    message: "Check the gig's priority level and set it again if necessary.",
  }, { db }).catch(() => console.warn("Unable to report unreadable priority reasons"));
}

function priorityJson({ source, reasons, cause }: PriorityDecision) {
  // Rule JSON must be digit-free, including metadata. Only owner edits carry an ISO date.
  return JSON.stringify(source === "manual"
    ? { source, reasons, at: new Date().toISOString() }
    : { source, reasons, cause });
}

export function setPriorityLevel(key: string, decision: PriorityDecision, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  const result = db.prepare("UPDATE gigs SET priority_level=?, priority_reasons=? WHERE key=?")
    .run(decision.levelId, priorityJson(decision), key);
  if (!result.changes) throw new Error("setPriorityLevel: unknown gig key");
}

export function recomputePriorityLevels(config: Config, opts: DbOption = {}) {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    let updated = 0, kept = 0;
    const rows = db.prepare("SELECT * FROM gigs WHERE status != 'archived'").all() as unknown as GigRow[];
    for (const row of rows) {
      const gig = toStoredGig(row, db);
      if (gig.priorityLevelSource === "manual") {
        kept++;
        continue;
      }
      setPriorityLevel(gig.key, { ...assignPriorityLevel(gig, config), source: "rule" }, { db });
      updated++;
    }
    return { updated, kept };
  });
}

function toStoredGig(row: GigRow, db: DatabaseSync, readOnly = false): StoredGig {
  const priority = readPriority(row, db, readOnly);
  return {
    priorityLevel: priority ? row.priority_level : null,
    priorityReasons: priority?.reasons ?? [],
    priorityLevelSource: priority?.source,
    unleveledCause: priority?.cause,
    sourceId: row.source_id,
    externalId: row.external_id,
    key: row.key,
    title: row.title,
    company: row.company ?? undefined,
    url: row.url,
    compAnomaly: row.comp_anomaly ? JSON.parse(row.comp_anomaly) : undefined,
    rate: row.rate_unit
      ? {
          min: row.rate_min ?? undefined,
          max: row.rate_max ?? undefined,
          unit: row.rate_unit as NonNullable<Gig["rate"]>["unit"],
        }
      : undefined,
    weeklyHours: row.weekly_hours ?? undefined,
    remote: row.remote === null ? undefined : row.remote === 1,
    contractToHire: row.contract_to_hire === null ? undefined : row.contract_to_hire === 1,
    employmentType: (row.employment_type as Gig["employmentType"] | null) ?? undefined,
    stage: (row.stage as Gig["stage"] | null) ?? undefined,
    postedAt: row.posted_at ?? undefined,
    description: row.description ?? undefined,
    raw: row.raw !== null ? JSON.parse(row.raw) : undefined,
    tier: (row.tier as Gig["tier"] | null) ?? undefined,
    matchedProfileIds: row.matched_profile_ids !== null ? JSON.parse(row.matched_profile_ids) : undefined,
    matchedGroupIds: row.matched_group_ids !== null ? JSON.parse(row.matched_group_ids) : undefined,
    matchedGroupTiers: row.matched_group_tiers !== null ? JSON.parse(row.matched_group_tiers) : undefined,
    aiFlags: row.ai_flags !== null ? JSON.parse(row.ai_flags) : undefined,
    matchScore: row.match_score ?? undefined,
    matchedGroupScores: row.matched_group_scores !== null ? JSON.parse(row.matched_group_scores) : undefined,
    matchedGroupBands: row.matched_group_bands !== null ? JSON.parse(row.matched_group_bands) : undefined,
    matchBand: (row.match_band as Gig["matchBand"] | null) ?? undefined,
    matchedGroupProfileIds: row.matched_group_profile_ids !== null ? JSON.parse(row.matched_group_profile_ids) : undefined,
    matchedRankBuckets: row.matched_rank_buckets !== null ? JSON.parse(row.matched_rank_buckets) : undefined,
    rankBucket: row.rank_bucket !== null ? JSON.parse(row.rank_bucket) : undefined,
    closesAt: row.closes_at ?? undefined,
    applyUrl: row.apply_url ?? undefined,
    location: row.location ?? undefined,
    ...(row.paywalled === 1 && { paywalled: true }),
    ...(row.visible_browser_only === 1 && { visibleBrowserOnly: true }),
    ...(row.how_to_apply && { howToApply: parseHowToApply(row.how_to_apply) }),
    boardMatchScore: row.board_match_score ?? undefined,
    ...(row.board_match_score !== null && { boardMatchSource: row.board_match_source ?? row.source_id }),
    ...(row.assessment !== null && { assessment: row.assessment as GigAssessmentKind }),
    status: row.status as GigStatus,
    outcomeSource: row.outcome_source ?? null,
    outcomeReason: (row.outcome_reason as OutcomeReason | null) ?? null,
    outcomeNote: row.outcome_note ?? null,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    unavailableSince: row.unavailable_since,
    reappearedAt: row.reappeared_at,
  };
}

export function resolveGigKey(key: string, opts: DbOption = {}): string {
  const alias = (opts.db ?? getDb()).prepare("SELECT gig_key FROM gig_aliases WHERE alias_key = ?").get(key) as { gig_key: string } | undefined;
  return alias?.gig_key ?? key;
}

export function listGigAliases(opts: DbOption = {}): { gig_key: string; source_id: string; external_id: string; url: string }[] {
  return (opts.db ?? getDb()).prepare("SELECT gig_key, source_id, external_id, url FROM gig_aliases").all() as ReturnType<typeof listGigAliases>;
}

/**
 * Every listing id a gig carries: its own URL's and its off-site apply
 * URL's board and ATS listing ids (listing-identity.ts), plus the employer
 * ATS job either URL names through a board out-link (`/apply?redirect=`).
 * The wrapped ATS job is what lets a TalentHop or Jobgether listing merge
 * with the same job from any other source (PANT-1961).
 */
function listingIdsOf(url: string, applyUrl?: string | null): string[] {
  const urls = [url, applyUrl].filter((value): value is string => typeof value === "string" && value.length > 0);
  return [...new Set([
    ...boardListingIdsOf(url, applyUrl),
    ...urls.map((value) => resolveJobUrl(value)?.ats?.identity).filter((id): id is string => id !== undefined),
  ])];
}

/** True for a source that is one of the major job boards (store/listing-identity.ts JOB_BOARDS). */
function isCrossPostingBoard(sourceId: string): boolean {
  return JOB_BOARD_SOURCE_IDS.includes(sourceId);
}

/** Called only for a new source key, inside the ingest transaction. */
function linkDuplicateGig(db: DatabaseSync, key: string, gig: Gig): string | undefined {
  const alias = resolveGigKey(key, { db });
  if (alias !== key) return alias;
  const ownIds = listingIdsOf(gig.url, gig.applyUrl);
  const candidates = db.prepare(`
    SELECT g.key, g.source_id, g.title, g.company, g.url, g.apply_url, a.gig_key IS NOT NULL AS applied
    FROM gigs g LEFT JOIN applications a ON a.gig_key = g.key
    WHERE g.source_id <> ?
  `).all(gig.sourceId) as { key: string; source_id: string; title: string; company: string | null; url: string; apply_url: string | null; applied: number }[];
  const exact = new Set<string>();
  const excluded = new Set<string>();
  if (ownIds.length > 0) {
    const identities = [
      ...candidates.map((other) => ({ key: other.key, ids: listingIdsOf(other.url, other.apply_url) })),
      ...listGigAliases({ db }).map((other) => ({ key: other.gig_key, ids: listingIdsOf(other.url) })),
    ];
    for (const other of identities) {
      if (other.ids.some((id) => ownIds.includes(id))) exact.add(other.key);
      else if (other.ids.some((id) => ownIds.some((own) => own.split(":")[0] === id.split(":")[0]))) excluded.add(other.key);
    }
  }
  // A cross-posting job board (PANT-1963) carries other employers' roles,
  // so the same employer and title on another source is the same job even
  // before anyone applied. Elsewhere only an applied gig is matched this way.
  const crossPosted = (otherSource: string) => isCrossPostingBoard(gig.sourceId) || isCrossPostingBoard(otherSource);
  const matches = exact.size > 0 ? [...exact] : candidates.filter((other) =>
    (other.applied || crossPosted(other.source_id)) && other.company && gig.company && !excluded.has(other.key) &&
    sameCompanyRole({ company: other.company, role: other.title }, { company: gig.company, role: gig.title })
  ).map((other) => other.key);
  if (matches.length !== 1) return undefined;
  const canonical = matches[0]!;
  db.prepare("INSERT INTO gig_aliases (alias_key, gig_key, source_id, external_id, url) VALUES (?, ?, ?, ?, ?)")
    .run(key, canonical, gig.sourceId, gig.externalId, gig.url);
  return canonical;
}

interface UpsertOneResult {
  key: string;
  inserted: boolean;
  /** True iff this gig had a non-null unavailableSince immediately before this upsert. */
  reappeared: boolean;
}

/**
 * Insert-or-update a single gig row. Preserves `status` and `first_seen` on
 * an existing row — a re-scan must never reset an "applied" gig back to
 * "new", and firstSeen is meant to never move. Also clears
 * `unavailable_since` unconditionally: reappearing in a scan is definitionally
 * "not unavailable anymore", regardless of how it got flagged.
 *
 * rank-buckets epic, grill-pass fix: also preserves any per-group
 * `matched_rank_buckets` entry with `source: "manual"` on an existing
 * row — the same "a re-scan must never silently reset something the
 * owner explicitly set" principle `status` above already gets, extended
 * to the confirm/override control (setRankBucket()). Without this, a
 * gig re-seen on the next scan would have its manual confirmation
 * clobbered by the freshly-recomputed rule/AI result, exactly like
 * `status`/`first_seen` would be without their own preservation logic.
 */
function upsertOne(db: DatabaseSync, gig: Gig, now: string, distinctApplication = false): UpsertOneResult {
  const key = gigKey(gig.sourceId, gig.externalId);
  const existing = db.prepare("SELECT key, priority_level, priority_reasons, unavailable_since, comp_anomaly, matched_rank_buckets FROM gigs WHERE key = ?").get(key) as
    | Pick<GigRow, "key" | "priority_level" | "priority_reasons" | "unavailable_since" | "comp_anomaly" | "matched_rank_buckets">
    | undefined;

  const previous: CompAnomaly | undefined = existing?.comp_anomaly ? JSON.parse(existing.comp_anomaly) : undefined;
  if (previous?.source === "manual") {
    gig = { ...gig, rate: previous.correctedRate ?? previous.originalRate, compAnomaly: previous };
  }
  if (!existing) {
    const canonical = distinctApplication ? resolveGigKey(key, { db }) : linkDuplicateGig(db, key, gig);
    // A mirror scan does not overwrite the primary source's metadata or delisting state.
    if (canonical && canonical !== key) {
      // ...but a board's own match score is the board's to give: keep it on
      // the canonical gig, labelled with the board (PANT-1961).
      if (gig.boardMatchScore !== undefined) {
        db.prepare("UPDATE gigs SET board_match_score = ?, board_match_source = ? WHERE key = ?").run(gig.boardMatchScore, gig.sourceId, canonical);
      }
      return { key: canonical, inserted: false, reappeared: reopenFromMirror(db, canonical, gig, now) };
    }
  }

  const existingManualRankBuckets: Record<string, RankBucketAssignment> = {};
  if (existing?.matched_rank_buckets) {
    const existingMap: Record<string, RankBucketAssignment> = JSON.parse(existing.matched_rank_buckets);
    for (const [groupId, assignment] of Object.entries(existingMap)) {
      if (assignment.source === "manual") existingManualRankBuckets[groupId] = assignment;
    }
  }
  const mergedRankBuckets =
    Object.keys(existingManualRankBuckets).length > 0
      ? { ...gig.matchedRankBuckets, ...existingManualRankBuckets }
      : gig.matchedRankBuckets;

  const assignment = gig.priorityAssignment;
  const keepPriority = existing && (!assignment || readPriority(existing, db)?.source === "manual");
  const params = {
    priority_level: keepPriority ? existing.priority_level : assignment?.levelId ?? null,
    priority_reasons: keepPriority ? existing.priority_reasons : assignment ? priorityJson({ ...assignment, source: "rule" }) : null,
    key,
    source_id: gig.sourceId,
    external_id: gig.externalId,
    title: gig.title,
    company: gig.company ?? null,
    url: gig.url,
    comp_anomaly: gig.compAnomaly ? JSON.stringify(gig.compAnomaly) : null,
    rate_min: gig.rate?.min ?? null,
    rate_max: gig.rate?.max ?? null,
    rate_unit: gig.rate?.unit ?? null,
    weekly_hours: gig.weeklyHours ?? null,
    remote: gig.remote === undefined ? null : gig.remote ? 1 : 0,
    contract_to_hire: gig.contractToHire === undefined ? null : gig.contractToHire ? 1 : 0,
    employment_type: gig.employmentType ?? null,
    stage: gig.stage ?? null,
    posted_at: gig.postedAt ?? null,
    description: gig.description ?? null,
    raw: gig.raw === undefined ? null : JSON.stringify(gig.raw),
    tier: gig.tier ?? null,
    matched_profile_ids: gig.matchedProfileIds === undefined ? null : JSON.stringify(gig.matchedProfileIds),
    matched_group_ids: gig.matchedGroupIds === undefined ? null : JSON.stringify(gig.matchedGroupIds),
    matched_group_tiers: gig.matchedGroupTiers === undefined ? null : JSON.stringify(gig.matchedGroupTiers),
    ai_flags: gig.aiFlags === undefined ? null : JSON.stringify(gig.aiFlags),
    match_score: gig.matchScore ?? null,
    matched_group_scores: gig.matchedGroupScores === undefined ? null : JSON.stringify(gig.matchedGroupScores),
    matched_group_bands: gig.matchedGroupBands === undefined ? null : JSON.stringify(gig.matchedGroupBands),
    match_band: gig.matchBand ?? null,
    matched_group_profile_ids: gig.matchedGroupProfileIds === undefined ? null : JSON.stringify(gig.matchedGroupProfileIds),
    matched_rank_buckets: mergedRankBuckets === undefined ? null : JSON.stringify(mergedRankBuckets),
    rank_bucket: gig.rankBucket === undefined ? null : JSON.stringify(gig.rankBucket),
    closes_at: gig.closesAt ?? null,
    apply_url: gig.applyUrl ?? null,
    location: gig.location ?? null,
    paywalled: gig.paywalled ? 1 : null,
    visible_browser_only: gig.visibleBrowserOnly ? 1 : null,
    how_to_apply: gig.howToApply?.length ? JSON.stringify(gig.howToApply) : null,
    board_match_score: gig.boardMatchScore ?? null,
    board_match_source: gig.boardMatchScore !== undefined ? gig.sourceId : null,
    assessment: gig.assessment ?? null,
    now,
  };

  if (!existing) {
    db.prepare(
      `INSERT INTO gigs (
         key, source_id, external_id, title, company, url, comp_anomaly, rate_min, rate_max, rate_unit,
         weekly_hours, remote, contract_to_hire, employment_type, stage, posted_at, description, raw, tier,
         matched_profile_ids, matched_group_ids, matched_group_tiers, ai_flags, match_score, matched_group_scores,
         matched_group_bands, match_band, matched_group_profile_ids, matched_rank_buckets, rank_bucket, priority_level, priority_reasons, closes_at, apply_url, location, board_match_score, board_match_source, paywalled, visible_browser_only, how_to_apply, assessment, status, first_seen, last_seen, unavailable_since, reappeared_at
       ) VALUES (
         :key, :source_id, :external_id, :title, :company, :url, :comp_anomaly, :rate_min, :rate_max, :rate_unit,
         :weekly_hours, :remote, :contract_to_hire, :employment_type, :stage, :posted_at, :description, :raw, :tier,
         :matched_profile_ids, :matched_group_ids, :matched_group_tiers, :ai_flags, :match_score, :matched_group_scores,
         :matched_group_bands, :match_band, :matched_group_profile_ids, :matched_rank_buckets, :rank_bucket, :priority_level, :priority_reasons, :closes_at, :apply_url, :location, :board_match_score, :board_match_source, :paywalled, :visible_browser_only, :how_to_apply, :assessment, 'new', :now, :now, NULL, NULL
       )`,
    ).run(params);
    return { key, inserted: true, reappeared: false };
  }

  const wasUnavailable = existing.unavailable_since !== null;
  // node:sqlite rejects named parameters that don't appear in the SQL text
  // (allowUnknownNamedParameters defaults to false), so this only binds the
  // subset of `params` this UPDATE actually references — not the full insert shape.
  db.prepare(
    `UPDATE gigs SET
       -- Likewise a scan that lists it without a company (a cached recipe with no company selector) keeps the stored one (PANT-3060).
       title = :title, company = CASE WHEN coalesce(trim(:company), '') = '' THEN company ELSE :company END, url = :url,
       comp_anomaly = :comp_anomaly, rate_min = :rate_min, rate_max = :rate_max, rate_unit = :rate_unit,
       weekly_hours = :weekly_hours, remote = :remote, contract_to_hire = :contract_to_hire,
       employment_type = :employment_type,
       stage = :stage, posted_at = :posted_at,
       -- A scan that lists the gig without its description (a feed card) keeps the one already read (PANT-2813).
       description = CASE WHEN coalesce(trim(:description), '') = '' THEN description ELSE :description END,
       raw = :raw, tier = :tier,
       matched_profile_ids = :matched_profile_ids,
       matched_group_ids = :matched_group_ids,
       matched_group_tiers = :matched_group_tiers,
       ai_flags = :ai_flags,
       match_score = :match_score,
       matched_group_scores = :matched_group_scores,
       matched_group_bands = :matched_group_bands,
       match_band = :match_band,
       matched_group_profile_ids = :matched_group_profile_ids,
       matched_rank_buckets = :matched_rank_buckets,
       rank_bucket = :rank_bucket,
       priority_level = :priority_level,
       priority_reasons = :priority_reasons,
       closes_at = :closes_at,
       apply_url = :apply_url,
       -- A scan whose card omits the location keeps the one a detail read found (PANT-3060).
       location = coalesce(:location, location),
       paywalled = :paywalled,
       visible_browser_only = :visible_browser_only,
       how_to_apply = :how_to_apply,
       -- A score another board gave this gig (its listing merged here) stays
       -- when this source's own scan carries none (PANT-1961).
       board_match_score = CASE WHEN :board_match_score IS NULL AND board_match_source IS NOT NULL AND board_match_source <> source_id
         THEN board_match_score ELSE :board_match_score END,
       board_match_source = CASE WHEN :board_match_score IS NULL AND board_match_source IS NOT NULL AND board_match_source <> source_id
         THEN board_match_source ELSE :board_match_source END,
       assessment = :assessment,
       last_seen = :now,
       unavailable_since = NULL,
       reappeared_at = CASE WHEN :was_unavailable THEN :now ELSE reappeared_at END
     WHERE key = :key`,
  ).run({
    title: params.title,
    company: params.company,
    url: params.url,
    comp_anomaly: params.comp_anomaly,
    rate_min: params.rate_min,
    rate_max: params.rate_max,
    rate_unit: params.rate_unit,
    weekly_hours: params.weekly_hours,
    remote: params.remote,
    contract_to_hire: params.contract_to_hire,
    employment_type: params.employment_type,
    stage: params.stage,
    posted_at: params.posted_at,
    description: params.description,
    raw: params.raw,
    tier: params.tier,
    matched_profile_ids: params.matched_profile_ids,
    matched_group_ids: params.matched_group_ids,
    matched_group_tiers: params.matched_group_tiers,
    ai_flags: params.ai_flags,
    match_score: params.match_score,
    matched_group_scores: params.matched_group_scores,
    matched_group_bands: params.matched_group_bands,
    match_band: params.match_band,
    matched_group_profile_ids: params.matched_group_profile_ids,
    matched_rank_buckets: params.matched_rank_buckets,
    rank_bucket: params.rank_bucket,
    priority_level: params.priority_level,
    priority_reasons: params.priority_reasons,
    closes_at: params.closes_at,
    apply_url: params.apply_url,
    location: params.location,
    paywalled: params.paywalled,
    visible_browser_only: params.visible_browser_only,
    how_to_apply: params.how_to_apply,
    board_match_score: params.board_match_score,
    board_match_source: params.board_match_source,
    assessment: params.assessment,
    now: params.now,
    key: params.key,
    was_unavailable: wasUnavailable ? 1 : 0,
  });

  if (gig.pageRead) stampPageRead(db, key, now);
  reopenIfScanClosed(db, key, now, gig.pageRead === "open");
  refreshQueuePay(db, key, effectiveAnnualPostedPay(gig));
  return { key, inserted: false, reappeared: wasUnavailable };
}

/**
 * Undoes the scan's own closing of a gig a scan now sees live (#700): the
 * inverse of `flagOneUnavailable()`. It looks at how the row was closed, not
 * at whether it was unavailable a moment ago, so a row that came back in an
 * earlier scan heals on its next sighting. Only an outcome the scan wrote is
 * undone; what a person, an agent, mail or a tracker decided stays.
 *
 * A gig that was only missing opens on any sighting. One whose page said
 * closed, or whose kind is not known, opens only when `pageOpen`: this scan
 * read its page and it takes applications. A list alone proves nothing there.
 *
 * An application on record always wins: such a gig takes the status its
 * ledger stage implies, or stays closed, and never becomes "new". Returns
 * whether the gig was reopened.
 */
function reopenIfScanClosed(db: DatabaseSync, key: string, now: string, pageOpen: boolean): boolean {
  const row = db.prepare(`SELECT outcome_reason, outcome_note, closed_as FROM gigs
    WHERE key = ? AND status = 'archived' AND outcome_source = 'scan'`).get(key) as
    | Pick<GigRow, "outcome_reason" | "outcome_note" | "closed_as">
    | undefined;
  if (!row || (closingKind(row) !== "missing" && !pageOpen)) return false;

  let status: GigStatus | undefined;
  if (row.outcome_reason === "expired_unapplied") {
    // Before #700 an archive by a person kept the scan's source; the reason they gave replaced its note.
    if (!/^Listing .* before we ever applied\.$/.test(row.outcome_note ?? "")) return false;
    const stage = currentStage(db, key);
    if (stage) status = gigStatusForStage(stage);
    else if (!db.prepare("SELECT 1 FROM application_drafts WHERE gig_key = ? AND status = 'submitted'").get(key)) status = "new";
  } else if (row.outcome_reason === "withdrawn") {
    // The same check, on the one sentence scans have ever written for an applied gig.
    if (!/^Listing .* while our application was in progress — likely withdrawn, filled, or cancelled by the company\.$/.test(row.outcome_note ?? "")) return false;
    const stage = stageBeforeScanExpiry(db, key);
    if (stage) {
      writeStage(db, key, stage, { source: "scan", at: now, evidence: "Listing seen again" });
      status = gigStatusForStage(stage);
    }
  }
  if (!status || status === "archived") return false;
  db.prepare("UPDATE gigs SET status = ?, outcome_source = NULL, outcome_reason = NULL, outcome_note = NULL, closed_as = NULL WHERE key = ?").run(status, key);
  if (status === "new") reviveReopenedApplyItem(db, key, now);
  return true;
}

const saidClosedBy = (sourceId: string) => `said-closed:${sourceId}`;

/**
 * How a scan closed this row: "missing", `said-closed:<source id>`, or null
 * when nothing tells. A row closed before `closed_as` existed has only the
 * note flagOneUnavailable() wrote, which names the source; any other text
 * tells nothing. There "disappeared" from a source that reads the pages of
 * closed gigs counts as said closed: it used to drop closed postings from
 * its list, so only its page can tell.
 */
function closingKind(row: Pick<GigRow, "closed_as" | "outcome_note">): string | null {
  if (row.closed_as) return row.closed_as;
  const note = /^Listing (disappeared from|was marked closed on) (.+) (?:before we ever applied\.$|while our application was in progress)/.exec(row.outcome_note ?? "");
  if (!note) return null;
  const sourceId = note[2]!;
  return note[1] === "disappeared from" && !getSource(sourceId)?.readsClosedGigPages ? "missing" : saidClosedBy(sourceId);
}

function stampPageRead(db: DatabaseSync, key: string, now: string): void {
  db.prepare("UPDATE gigs SET page_read_at = ? WHERE key = ?").run(now, key);
}

/**
 * A listing stored under another source's gig (a LinkedIn repost of a
 * Ladders job) does not change that gig's availability, except to take back
 * its own word: when this source's page had said closed and now shows open.
 */
function reopenFromMirror(db: DatabaseSync, key: string, gig: Gig, now: string): boolean {
  const row = db.prepare("SELECT closed_as, outcome_note FROM gigs WHERE key = ?").get(key) as Pick<GigRow, "closed_as" | "outcome_note"> | undefined;
  if (!gig.pageRead || !row || closingKind(row) !== saidClosedBy(gig.sourceId)) return false;
  stampPageRead(db, key, now);
  if (gig.pageRead !== "open" || !reopenIfScanClosed(db, key, now, true)) return false;
  return Number(db.prepare("UPDATE gigs SET unavailable_since = NULL, reappeared_at = ? WHERE key = ? AND unavailable_since IS NOT NULL").run(now, key).changes) > 0;
}

/**
 * Which of `gigs` (listings a source just saw) are stored as closed by a scan
 * and need a reading of their own page before they can open again, oldest
 * reading first, never-read before all. A source gives these a small share of
 * its page budget. See reopenIfScanClosed().
 */
export function listAwaitingPageRead<T extends Pick<Gig, "sourceId" | "externalId">>(gigs: T[], opts: DbOption = {}): T[] {
  const db = opts.db ?? getDb();
  const find = db.prepare(`SELECT source_id, page_read_at, closed_as, outcome_note FROM gigs
    WHERE key = ? AND status = 'archived' AND outcome_source = 'scan'`);
  return gigs
    .flatMap((gig) => {
      const key = resolveGigKey(gigKey(gig.sourceId, gig.externalId), { db });
      const row = find.get(key) as Pick<GigRow, "source_id" | "page_read_at" | "closed_as" | "outcome_note"> | undefined;
      const kind = row && closingKind(row);
      if (!row || kind === "missing" || (row.source_id !== gig.sourceId && kind !== saidClosedBy(gig.sourceId))) return [];
      return [{ gig, readAt: row.page_read_at ?? "" }];
    })
    .sort((a, b) => (a.readAt < b.readAt ? -1 : a.readAt > b.readAt ? 1 : 0))
    .map(({ gig }) => gig);
}

/**
 * Flags gigs from `sourceId` that are still marked available but weren't in
 * `seenKeys` this scan. Only call this for a source that returned >=1 gig —
 * see recordScan()'s doc for why a zero-result or errored source must never
 * reach here.
 *
 * ALSO auto-classifies WHY, for the two cases where a delisting itself is
 * the only signal we'll ever get (status-reconciliation-outcomes story,
 * product-review-followups epic — owner's own words, 2026-09-01: "any that
 * we missed because they closed it or something (we didn't apply)" and
 * "they removed the contract"):
 *
 * - A `"new"` gig disappearing means we never even applied before it was
 *   gone — auto-archived with `outcomeReason: "expired_unapplied"`.
 * - An `"applied"`/`"interview"` gig disappearing with no explicit rejection
 *   (that would already have come through a status-reconciliation pass —
 *   see src/lib/trackers/) means the company most
 *   likely pulled or filled the role without telling us — auto-archived
 *   with `outcomeReason: "withdrawn"`.
 * - An already-`"archived"`/`"ignored"` gig going unavailable gets ONLY
 *   `unavailable_since` touched — never overwrites an existing outcome
 *   (e.g. one a status-reconciliation pass already set from a real,
 *   explicit platform label, which is more authoritative than this
 *   heuristic).
 */
function flagUnavailableForSource(
  db: DatabaseSync,
  sourceId: string,
  seenKeys: ReadonlySet<string>,
  now: string,
  closeApplications: boolean,
): string[] {
  const stillAvailable = db
    .prepare("SELECT key, status FROM gigs WHERE source_id = ? AND unavailable_since IS NULL")
    .all(sourceId) as { key: string; status: string }[];

  const flagged: string[] = [];
  const flagOnlyStmt = db.prepare("UPDATE gigs SET unavailable_since = :now WHERE key = :key");
  const flagAndArchiveStmt = db.prepare(
    `UPDATE gigs SET unavailable_since = :now, status = 'archived', outcome_source = 'scan', outcome_reason = :outcome_reason, outcome_note = :outcome_note, closed_as = 'missing' WHERE key = :key`,
  );
  for (const row of stillAvailable) {
    if (seenKeys.has(row.key)) continue;
    flagOneUnavailable(db, row, now, closeApplications, `disappeared from ${sourceId}`, { flagOnlyStmt, flagAndArchiveStmt });
    flagged.push(row.key);
  }
  return flagged;
}

type Statement = ReturnType<DatabaseSync["prepare"]>;

/** Flags one available gig unavailable and classifies why; `what` reads "Listing <what>". */
function flagOneUnavailable(
  db: DatabaseSync,
  row: { key: string; status: string },
  now: string,
  closeApplications: boolean,
  what: string,
  stmts: { flagOnlyStmt: Statement; flagAndArchiveStmt: Statement },
): void {
  if (row.status === "new") {
    stmts.flagAndArchiveStmt.run({
      now,
      key: row.key,
      outcome_reason: "expired_unapplied" satisfies OutcomeReason,
      outcome_note: `Listing ${what} before we ever applied.`,
    });
  } else if (closeApplications && (row.status === "applied" || row.status === "interview")) {
    stmts.flagAndArchiveStmt.run({
      now,
      key: row.key,
      outcome_reason: "withdrawn" satisfies OutcomeReason,
      outcome_note: `Listing ${what} while our application was in progress — likely withdrawn, filled, or cancelled by the company.`,
    });
    // The ledger's word for "the listing went away with no decision".
    writeStage(db, row.key, "expired", { source: "scan", at: now, evidence: `Listing ${what}` });
  } else {
    stmts.flagOnlyStmt.run({ now, key: row.key });
  }
}

/**
 * A gig its source shows as closed (Gig.closed): flag the stored row, or
 * the row it is an alias of, unavailable. Never inserts a closed gig.
 * Records that its source said closed, not only that it was missing (#700).
 * Returns the flagged key, if one was flagged.
 */
function flagClosedGig(db: DatabaseSync, gig: Gig, now: string, closeApplications: boolean): string | undefined {
  let key = resolveGigKey(gigKey(gig.sourceId, gig.externalId), { db });
  let row = db.prepare("SELECT key, status, unavailable_since FROM gigs WHERE key = ?").get(key) as
    | { key: string; status: string; unavailable_since: string | null }
    | undefined;
  if (!row) {
    // Not stored under this source: the same listing seen on another board
    // (a Ladders repost on LinkedIn) is still the same closed posting.
    const ids = listingIdsOf(gig.url, gig.applyUrl);
    if (ids.length === 0) return undefined;
    const others = db.prepare("SELECT key, url, apply_url FROM gigs WHERE unavailable_since IS NULL").all() as
      { key: string; url: string; apply_url: string | null }[];
    const same = others.filter((other) => listingIdsOf(other.url, other.apply_url).some((id) => ids.includes(id)));
    if (same.length !== 1) return undefined;
    key = same[0]!.key;
    row = db.prepare("SELECT key, status, unavailable_since FROM gigs WHERE key = ?").get(key) as typeof row;
  }
  if (!row) return undefined;
  const available = row.unavailable_since === null;
  if (available) flagOneUnavailable(db, row, now, closeApplications, `was marked closed on ${gig.sourceId}`, {
    flagOnlyStmt: db.prepare("UPDATE gigs SET unavailable_since = :now WHERE key = :key"),
    flagAndArchiveStmt: db.prepare(
      `UPDATE gigs SET unavailable_since = :now, status = 'archived', outcome_source = 'scan', outcome_reason = :outcome_reason, outcome_note = :outcome_note, closed_as = NULL WHERE key = :key`,
    ),
  });
  // Also for a gig a scan closed earlier, as missing or for a reason not
  // known. The gig's own source has the last word over a mirror's.
  const closed = db.prepare(`SELECT source_id, closed_as, outcome_note FROM gigs
    WHERE key = ? AND status = 'archived' AND outcome_source = 'scan'`).get(row.key) as
    | Pick<GigRow, "source_id" | "closed_as" | "outcome_note">
    | undefined;
  if (closed) {
    const own = saidClosedBy(closed.source_id);
    db.prepare("UPDATE gigs SET page_read_at = ?, closed_as = ? WHERE key = ?")
      .run(now, closingKind(closed) === own ? own : saidClosedBy(gig.sourceId), row.key);
  }
  return available ? row.key : undefined;
}

/**
 * a-imports-assessed (PANT-3103): judges a gig the store is about to create.
 * The tool layer passes `(gig) => assessGig(gig, config)`; the store never
 * loads config itself, so without it the gig is stored unassessed.
 */
export interface AssessOption {
  assess?: (gig: Gig) => GigAssessment;
}

/** `gig` stamped with its assessment, as a scan would store it before any AI step. */
export function assessedGig(gig: Gig, a: GigAssessment): Gig {
  return {
    ...gig,
    tier: a.tier,
    matchedProfileIds: a.gate.matchedProfiles,
    matchedGroupIds: a.matchedGroupIds,
    matchedGroupTiers: a.groupTiers,
    matchScore: a.score,
    matchedGroupScores: a.groupScores,
    matchBand: a.band,
    matchedGroupBands: a.groupBands,
    matchedGroupProfileIds: a.groupProfileIds,
    assessment: a.assessment,
    priorityAssignment: a.priorityAssignment,
  };
}

/**
 * Stores a gig that did not come from a scan (an application made
 * elsewhere, a row found on a board's tracker) if it is not stored yet.
 * Unlike `recordScan()` this never updates an existing row, never runs
 * delisting detection and records no scan: the gig is only there so an
 * application can refer to it.
 */
export function ensureGig(gig: Gig, opts: DbOption & AssessOption & { now?: string; distinctApplication?: boolean } = {}): { key: string; inserted: boolean } {
  const db = opts.db ?? getDb();
  const key = gigKey(gig.sourceId, gig.externalId);
  return withTransaction(db, () => {
    if (db.prepare("SELECT 1 FROM gigs WHERE key = ?").get(key)) return { key, inserted: false };
    const toStore = opts.assess ? assessedGig(gig, opts.assess(gig)) : gig;
    const stored = upsertOne(db, toStore, opts.now ?? new Date().toISOString(), opts.distinctApplication);
    return { key: stored.key, inserted: stored.inserted };
  });
}

export interface RecordScanOptions {
  /** Use a specific connection (tests). Defaults to the shared getDb(). */
  db?: DatabaseSync;
  /** Override the "now" timestamp (tests only). Defaults to `new Date().toISOString()`. */
  now?: string;
  closeApplications?: boolean;
}

/**
 * Persists one radar scan's results and runs delisting detection.
 *
 * For every batch: upserts each gig (see upsertOne — status/firstSeen are
 * preserved, unavailableSince is cleared on reappearance, and a gig the scan
 * itself had closed may be reopened, see reopenIfScanClosed). Then, ONLY for
 * batches that contained >=1 gig, flags every previously-available gig from
 * that same source that didn't reappear this scan as `unavailableSince`.
 *
 * The critical rule (see docs/ARCHITECTURE.md "no silent zero"): a source
 * that returned zero gigs, or that isn't in `batches` at all because its
 * fetch threw, NEVER causes a flag. Both cases look identical to this
 * function (the source contributed nothing to `sourcesWithResults`) — an
 * empty result is exactly as untrustworthy as an outage for the purpose of
 * declaring every one of that source's stored gigs delisted. Flagging on a
 * source outage would be a false-flag bug, not a real delisting signal.
 */
export function recordScan(batches: SourceScanBatch[], opts: RecordScanOptions = {}): ScanSummary {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();

  return withTransaction(db, () => {
    const upserted: ScanSummary["upserted"] = [];
    const reappeared: string[] = [];
    const flaggedUnavailable: string[] = [];
    const sourcesWithResults: string[] = [];

    for (const batch of batches) {
      const seenKeys = new Set<string>();
      let openGigs = 0;
      // Closed listings last: when a source lists one gig both ways, closed wins.
      for (const gig of [...batch.gigs.filter((g) => !g.closed), ...batch.gigs.filter((g) => g.closed)]) {
        if (gig.sourceId !== batch.sourceId) {
          throw new Error(
            `recordScan: gig.sourceId "${gig.sourceId}" (externalId "${gig.externalId}") ` +
              `does not match its batch's sourceId "${batch.sourceId}"`,
          );
        }
        if (gig.closed) {
          // The source itself says closed: a positive signal, so it holds
          // even for an incremental batch (isFullScan: false).
          const flagged = flagClosedGig(db, gig, now, opts.closeApplications ?? true);
          if (flagged) flaggedUnavailable.push(flagged);
          continue;
        }
        openGigs++;
        const result = upsertOne(db, gig, now);
        seenKeys.add(result.key);
        upserted.push({ key: result.key, inserted: result.inserted });
        if (result.reappeared) reappeared.push(result.key);
      }

      // Zero gigs (source ran fine, found nothing) => skip entirely. Do not
      // touch unavailable_since for anything from this source this scan.
      // A batch explicitly marked isFullScan:false (a status-reconciliation
      // backfill inserting one gig, never "here is everything this source
      // has") also never triggers delisting — see SourceScanBatch.isFullScan's
      // own doc comment for the real corruption bug this gate fixes.
      if (openGigs > 0 && batch.isFullScan !== false) {
        sourcesWithResults.push(batch.sourceId);
        flaggedUnavailable.push(...flagUnavailableForSource(db, batch.sourceId, seenKeys, now, opts.closeApplications ?? true));
      }
    }

    return { upserted, reappeared, flaggedUnavailable, sourcesWithResults };
  });
}

export interface DbOption {
  /** Use a specific connection (tests). Defaults to the shared getDb(). */
  db?: DatabaseSync;
}

export type StoredMatch = Pick<Gig, "matchedGroupIds" | "matchedGroupTiers" | "matchedGroupScores" | "matchedGroupBands" |
  "matchedGroupProfileIds" | "tier" | "matchScore" | "matchBand" | "matchedProfileIds">;
/** What a match rests on: the text that was read, and what the AI check said. */
type MatchBasis = StoredMatch & Pick<Gig, "description" | "aiFlags" | "assessment">;

/**
 * What is stored for each of `keys`, read with one query, for a scan whose
 * listings carry no text. A key that is not stored is absent.
 */
export function listStoredReadings(keys: string[], opts: DbOption = {}): Map<string, MatchBasis> {
  if (keys.length === 0) return new Map();
  const rows = (opts.db ?? getDb()).prepare(`SELECT key, description, assessment, ai_flags, tier, match_score, match_band, matched_profile_ids,
    matched_group_ids, matched_group_tiers, matched_group_scores, matched_group_bands, matched_group_profile_ids
    FROM gigs WHERE key IN (SELECT value FROM json_each(?))`).all(JSON.stringify(keys)) as unknown as GigRow[];
  const parse = (json: string | null) => json === null ? undefined : JSON.parse(json);
  return new Map(rows.map((row) => [row.key, {
    description: row.description ?? undefined,
    assessment: (row.assessment as GigAssessmentKind | null) ?? undefined,
    aiFlags: parse(row.ai_flags),
    tier: (row.tier as Gig["tier"] | null) ?? undefined,
    matchScore: row.match_score ?? undefined,
    matchBand: (row.match_band as Gig["matchBand"] | null) ?? undefined,
    matchedProfileIds: parse(row.matched_profile_ids),
    matchedGroupIds: parse(row.matched_group_ids),
    matchedGroupTiers: parse(row.matched_group_tiers),
    matchedGroupScores: parse(row.matched_group_scores),
    matchedGroupBands: parse(row.matched_group_bands),
    matchedGroupProfileIds: parse(row.matched_group_profile_ids),
  }]));
}

/** Whether any score is stored; an empty map holds none. */
const hasScore = (stored: StoredMatch) => stored.matchScore !== undefined || Object.keys(stored.matchedGroupScores ?? {}).length > 0;

/**
 * True when a matched group is stored but no score. Every scan stores a score,
 * so this match was made outside one, by someone who had read the posting. A
 * tier alone says nothing: a rules run also gives one to a gig nobody matched.
 */
export function isOutsideMatch(stored: StoredMatch): boolean {
  return !hasScore(stored) && !!stored.matchedGroupIds?.length;
}

/** False only when the AI check turned the gig down for this group. */
export const acceptedByAi = (gig: Pick<Gig, "aiFlags">, groupId: string) => gig.aiFlags?.[groupId]?.confirmed !== false;

/**
 * A gig without a description was matched by someone who had read the posting,
 * and its title cannot overrule that. So groups in `matched` that are new get what
 * `computed` says about them, with no lower tier, and the rest stays as stored.
 * No stored list means "every group of the source" to the levels, so it stays
 * unset, and a group that matches only fills in what is not stored.
 * Only entries of groups that `computed` does not know, because they are gone
 * or out of the source's scope, and groups the AI check turned down, are dropped.
 */
export function addToMatch(gig: MatchBasis, computed: GroupMatchResult, matched: string[], primary: string): StoredMatch {
  const before = gig.matchedGroupIds ?? [];
  const added = matched.filter((id) => acceptedByAi(gig, id) && !before.includes(id));
  const kept = before.filter((id) => acceptedByAi(gig, id) && id in computed.groupTiers);
  const listed = gig.matchedGroupIds !== undefined;
  const merge = <T>(stored: Record<string, T> | undefined, flat: T | undefined, fresh: Record<string, T>) => {
    const inScope = stored && Object.entries(stored).filter(([id]) => id in computed.groupTiers);
    if (!added.length) return !stored || inScope!.length === Object.keys(stored).length ? stored : inScope!.length ? Object.fromEntries(inScope!) : undefined;
    const base: Record<string, T> = Object.fromEntries(inScope ?? []);
    // Readers prefer group entries to the flat value, so the first entries must not hide it.
    if (flat !== undefined && primary && !(primary in base)) base[primary] = flat;
    for (const id of added) if (listed || !(id in base)) base[id] = fresh[id]!;
    return base;
  };
  const tiers = Object.fromEntries(added.map((id) =>
    [id, recheckedTier(gig.description, gig.matchedGroupTiers?.[id] ?? (id === primary ? gig.tier : undefined), computed.groupTiers[id]!)]));
  const primaryAdded = added.includes(primary);
  // Without a stored score the tier stands in for the fit; a title-only score would replace it.
  const addScores = (listed && !kept.length) || hasScore(gig);
  return {
    matchedGroupIds: listed ? [...kept, ...added] : undefined,
    matchedGroupTiers: merge(gig.matchedGroupTiers && { ...gig.matchedGroupTiers, ...tiers }, gig.tier, tiers),
    matchedGroupScores: addScores ? merge(gig.matchedGroupScores, gig.matchScore, computed.groupScores) : undefined,
    matchedGroupBands: merge(gig.matchedGroupBands, gig.matchBand, computed.groupBands),
    matchedGroupProfileIds: merge(gig.matchedGroupProfileIds, gig.matchedProfileIds, computed.groupProfileIds),
    tier: primaryAdded ? recheckedTier(gig.description, gig.tier, computed.groupTiers[primary]!) : gig.tier,
    matchScore: primaryAdded && addScores ? computed.groupScores[primary] : gig.matchScore,
    matchBand: primaryAdded && (listed || !gig.matchBand) ? computed.groupBands[primary] : gig.matchBand,
    matchedProfileIds: primaryAdded && (listed || !gig.matchedProfileIds) ? computed.groupProfileIds[primary] : gig.matchedProfileIds,
  };
}

export interface RematchOptions {
  db: DatabaseSync;
  populations: Record<string, number[]>;
  /** The owner's record for groups judged on duties; built from the career graph when absent and needed. */
  experience?: ExperienceLookup;
  /**
   * Judge from scratch even without a description (reassess_title_refusals,
   * PANT-4309): the stored tier is replaced rather than only raised, so the
   * write matches the preview. Only ever used for groups judged on duties,
   * where an unread listing is yellow by design, never refused on its title.
   */
  fresh?: boolean;
}

/** What rematchGroups() would store for `gig`, without writing it. The preview of reassess_title_refusals uses this. */
export function nextStoredMatch(
  gig: StoredGig,
  { sources, groups, profile }: Config,
  { db, populations, experience, fresh }: RematchOptions,
): { next: StoredMatch; matched: string[]; before: string[]; primary: string } {
  const ids = sources.find(s => s.id === gig.sourceId)?.groupIds;
  const scoped = groups.filter(g => !ids || ids.includes(g.id));
  const lookup = experience ?? (needsExperience(scoped) ? experienceLookup({ db }) : undefined);
  const result = matchGroups(gig, scoped, profile, populations, lookup);
  const primary = scoped[0]?.id ?? "";
  const before = gig.matchedGroupIds ?? [];
  const matched = result.matchedGroupIds.filter((id) => acceptedByAi(gig, id));
  const next: StoredMatch = fresh || gig.description?.trim() ? {
    matchedGroupIds: matched, matchedGroupTiers: result.groupTiers, matchedGroupScores: result.groupScores,
    matchedGroupBands: result.groupBands, matchedGroupProfileIds: result.groupProfileIds,
    tier: result.groupTiers[primary], matchScore: result.groupScores[primary], matchBand: result.groupBands[primary],
    matchedProfileIds: result.groupProfileIds[primary] ?? [],
  } : addToMatch(gig, result, matched, primary);
  return { next, matched, before, primary };
}

/**
 * Matches `gig` against its groups again and stores the result, except rank
 * buckets, which do not depend on the match. A group the AI check turned down
 * stays out. A gig without a description only gains (addToMatch()), unless a group is gone or out of scope.
 * `populations` holds the scores for "percentile" groups. `lost`: a stored
 * match was removed. `kept`: one stayed only because there is no text to judge.
 */
export function rematchGroups(
  gig: StoredGig,
  config: Config,
  { db, populations, experience, fresh }: RematchOptions,
): { matchedGroupIds: string[] | undefined; lost: boolean; kept: boolean } {
  const { next, matched, before, primary } = nextStoredMatch(gig, config, { db, populations, experience, fresh });
  const { matchedGroupIds } = next;
  const json = (value: unknown) => value === undefined ? null : JSON.stringify(value);
  db.prepare(`UPDATE gigs SET matched_group_ids=?, matched_group_tiers=?, matched_group_scores=?, matched_group_bands=?,
    matched_group_profile_ids=?, tier=?, match_score=?, match_band=?, matched_profile_ids=? WHERE key=?`).run(
    json(matchedGroupIds), json(next.matchedGroupTiers), json(next.matchedGroupScores), json(next.matchedGroupBands),
    json(next.matchedGroupProfileIds), next.tier === "green" && !acceptedByAi(gig, primary) ? "yellow" : next.tier ?? null,
    next.matchScore ?? null, next.matchBand ?? null, json(next.matchedProfileIds), gig.key,
  );
  return {
    matchedGroupIds,
    lost: before.some((id) => !matchedGroupIds?.includes(id)),
    kept: before.some((id) => matchedGroupIds?.includes(id) && !matched.includes(id)),
  };
}

/** Fetch a single stored gig by its key (`${sourceId}:${externalId}`). */
export function getGig(key: string, opts: DbOption & { readOnly?: boolean } = {}): StoredGig | undefined {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT * FROM gigs WHERE key = ?").get(key) as GigRow | undefined;
  return row ? toStoredGig(row, db, opts.readOnly) : undefined;
}

/** List stored gigs, optionally filtered by status / source / availability. Newest-first by firstSeen. */
export function listGigs(filter: GigFilter = {}, opts: DbOption = {}): StoredGig[] {
  const db = opts.db ?? getDb();
  const clauses: string[] = [];
  const params: Record<string, string> = {};

  if (filter.status) {
    clauses.push("status = :status");
    params.status = filter.status;
  }
  if (filter.sourceId) {
    clauses.push("source_id = :source_id");
    params.source_id = filter.sourceId;
  }
  if (filter.unavailable === true) clauses.push("unavailable_since IS NOT NULL");
  if (filter.unavailable === false) clauses.push("unavailable_since IS NULL");
  if (filter.groupId) {
    // Real JSON-array containment (json_each over the stringified array),
    // never a string LIKE/substring match -- a LIKE '%"a"%' style filter
    // would false-positive on a group id like "a2" containing "a". A gig
    // whose matched_group_ids is NULL (not yet evaluated against groups)
    // never matches: json_each(NULL) yields zero rows.
    clauses.push("EXISTS (SELECT 1 FROM json_each(matched_group_ids) WHERE json_each.value = :group_id)");
    params.group_id = filter.groupId;
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM gigs ${where} ORDER BY first_seen DESC`)
    .all(params) as unknown as GigRow[];
  return rows.map((row) => toStoredGig(row, db));
}

/**
 * The available gigs a board listed (PANT-1961): its own, plus those its
 * listings merged into under another source, found by the score it gave or
 * by its alias rows. What the board setup check scores.
 */
export function listBoardGigs(sourceId: string, opts: DbOption = {}): StoredGig[] {
  const db = opts.db ?? getDb();
  const rows = db.prepare(`
    SELECT * FROM gigs
    WHERE unavailable_since IS NULL
      AND (source_id = :source_id OR board_match_source = :source_id
        OR key IN (SELECT gig_key FROM gig_aliases WHERE source_id = :source_id))
    ORDER BY first_seen DESC
  `).all({ source_id: sourceId }) as unknown as GigRow[];
  return rows.map((row) => toStoredGig(row, db));
}

/**
 * sonar-sweep-header-global-masthead story (header-layout-cleanup epic).
 * The real SQL `MAX(last_seen)` aggregate across every stored gig -- the
 * same value `computeLastScanIso(listGigs())` would produce, but without
 * fetching a single row's content. Added because the sonar-sweep masthead
 * is moving into `layout.tsx` (rendered on EVERY route, not just the
 * Dashboard); `listGigs()`'s full row fetch (2000+ real rows for the
 * owner) is real, avoidable work when only this one aggregate is needed.
 * `null` when the table is empty (no gig has ever been scanned), matching
 * `computeLastScanIso()`'s own empty-list contract.
 */
export function getLastSeenMax(opts: DbOption = {}): string | null {
  const db = opts.db ?? getDb();
  const row = db.prepare("SELECT MAX(last_seen) AS max_last_seen FROM gigs").get() as { max_last_seen: string | null };
  return row.max_last_seen;
}

/**
 * Accounts registry (PANT-1941): `MAX(last_seen)` per source id -- the last
 * scan that returned a gig from each source. A source that never returned a
 * gig is absent from the map.
 */
export function lastSeenBySource(opts: DbOption = {}): Map<string, string> {
  const db = opts.db ?? getDb();
  const rows = db
    .prepare("SELECT source_id, MAX(last_seen) AS max_last_seen FROM gigs GROUP BY source_id")
    .all() as { source_id: string; max_last_seen: string | null }[];
  return new Map(rows.flatMap((r) => (r.max_last_seen ? [[r.source_id, r.max_last_seen] as const] : [])));
}

/**
 * customizable-tier-scoring epic. Every currently-stored `matchScore` for
 * `status: "new"` gigs matching `groupId` — "how does this gig compare to
 * everything you still need to decide on," not every gig ever seen. This
 * is the population `TierScoringMode: {kind:"percentile"}` ranks a new
 * gig's own score against (see `matching/score-tiering.ts`'s
 * `computeTier()`). Reuses `listGigs()`'s own filtering rather than a
 * second, duplicated query — a gig with no `matchScore` yet (e.g. not yet
 * re-scanned since this feature shipped) is simply excluded, never
 * counted as a zero.
 */
export function listGroupScores(groupId: string, opts: DbOption = {}): number[] {
  return listGigs({ groupId, status: "new" }, opts)
    .map((g) => g.matchScore)
    .filter((score): score is number => score !== undefined);
}

/**
 * Explicitly set a gig's status (e.g. the user marks it "applied"). Throws if
 * the key doesn't exist. `note`, when given, is stored as the gig's
 * `outcomeNote` (e.g. why it was ignored); `outcomeReason` is left as is.
 *
 * One exception, for a gig a scan had closed (#700): "archived"/"ignored"
 * make the outcome the caller's own, whatever its reason, so a later sighting
 * never undoes a decision. "new" clears an `expired_unapplied` outcome and
 * `unavailableSince` (whoever sets it says the posting is open), and brings
 * back the queue row that was parked because the gig was closed.
 */
export function setStatus(key: string, status: GigStatus, opts: DbOption & StageLearned & { note?: string } = {}): void {
  const db = opts.db ?? getDb();
  withTransaction(db, () => {
    const result = opts.note === undefined
      ? db.prepare("UPDATE gigs SET status = :status WHERE key = :key").run({ status, key })
      : db.prepare("UPDATE gigs SET status = :status, outcome_note = :note WHERE key = :key").run({ status, note: opts.note, key });
    if (Number(result.changes) === 0) {
      throw new Error(`gigradar store: setStatus: no gig with key "${key}"`);
    }
    const meta = stageMeta(opts);
    if (status === "new") {
      db.prepare("UPDATE gigs SET unavailable_since = NULL WHERE key = ?").run(key);
      db.prepare(`UPDATE gigs SET outcome_source = NULL, outcome_reason = NULL, outcome_note = ?
        WHERE key = ? AND outcome_source = 'scan' AND outcome_reason = 'expired_unapplied'`).run(opts.note ?? null, key);
      reviveReopenedApplyItem(db, key, new Date().toISOString());
    } else if (status === "archived" || status === "ignored") {
      db.prepare("UPDATE gigs SET outcome_source = ? WHERE key = ? AND outcome_source = 'scan'").run(meta.source === "mail" ? "email" : meta.source, key);
    }
    // No application follows, so the slot is free at once. "archived" keeps it: a scan can archive a gig while its form is open.
    if (status === "ignored") finishReservation(db, key, "released");
    if (status === "applied" || status === "interview") recordUndatedApplication(db, key, meta);
    syncStageFromGigStatus(db, key, status, meta);
  });
}

/**
 * How a status or outcome write was learned, for the applications ledger
 * (#288): when the gig has an application, `setStatus()`/`setOutcome()`
 * also move its stage and write the history row. Defaults to `manual`.
 */
export interface StageLearned {
  learnedFrom?: StageSource;
  evidence?: string | null;
  at?: string;
}

function stageMeta(opts: StageLearned, fallbackEvidence: string | null = null): StageChangeMeta {
  return { source: opts.learnedFrom ?? "manual", evidence: opts.evidence ?? fallbackEvidence, at: opts.at };
}

/**
 * Explicitly set (or clear, passing `null`) a gig's `outcomeReason` +
 * `outcomeNote` — see `OutcomeReason`'s own doc comment (types.ts) for what
 * each value means and who sets it. Independent of `setStatus()` on
 * purpose: a status-reconciliation pass (src/lib/trackers/) determines status and outcome from the SAME scraped
 * row but the two are conceptually separate axes, and `recordScan()`'s own
 * auto-archival path (see flagUnavailableForSource()) sets both together
 * via raw SQL rather than this function, so this stays a single-purpose
 * primitive rather than growing setStatus()'s own signature. Throws if the
 * key doesn't exist, same convention as setStatus().
 */
export function setOutcome(key: string, reason: OutcomeReason | null, note: string | null, opts: DbOption & StageLearned = {}): void {
  const db = opts.db ?? getDb();
  withTransaction(db, () => {
    const result = db
      .prepare("UPDATE gigs SET outcome_source = :source, outcome_reason = :outcome_reason, outcome_note = :outcome_note WHERE key = :key")
      .run({
        source: reason === null ? null : opts.learnedFrom === "mail" ? "email" : opts.learnedFrom ?? "manual",
        outcome_reason: reason, outcome_note: note, key,
      });
    if (Number(result.changes) === 0) {
      throw new Error(`gigradar store: setOutcome: no gig with key "${key}"`);
    }
    syncStageFromOutcome(db, key, reason, stageMeta(opts, note));
  });
}

/**
 * Writes `tier` as given: a re-check passes it through recheckedTier() first.
 * stale-tier-retier-and-archive story (config-rebuild-and-match-quality
 * epic): explicitly re-stamps a gig's `tier` outside a scan — recordScan()
 * already overwrites tier on every RE-SEEN scan (its own UPSERT), but a
 * gig that stops being returned by its source never gets touched again;
 * this is the same write, callable directly for that maintenance pass
 * without needing a fake scan batch. Throws if the key doesn't exist, same
 * convention as setStatus()/setOutcome().
 */
export function setTier(key: string, tier: Gig["tier"], opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  const result = db.prepare("UPDATE gigs SET tier = :tier WHERE key = :key").run({ tier: tier ?? null, key });
  if (Number(result.changes) === 0) {
    throw new Error(`gigradar store: setTier: no gig with key "${key}"`);
  }
}

/**
 * stale-band-retier-alongside-tier story (rate-band-match-quality epic
 * follow-up). setTier()'s exact sibling for `matchBand`/`matchedGroupBands`
 * — explicitly re-stamps a gig's rate-band verdict outside a scan, same
 * as setTier() does for the keyword tier. Unlike tier's percentile
 * tierScoring mode, band recompute never needs a score population (see
 * match-band.ts's own computeMatchBand() — pure per-gig rate check), so
 * this is always safe to call for every scoped group, regardless of that
 * group's tierScoring kind. Throws if the key doesn't exist, same
 * convention as setTier()/setStatus()/setOutcome().
 */
export function setMatchBand(
  key: string,
  matchBand: Gig["matchBand"],
  matchedGroupBands: Gig["matchedGroupBands"],
  opts: DbOption = {},
): void {
  const db = opts.db ?? getDb();
  const result = db
    .prepare("UPDATE gigs SET match_band = :match_band, matched_group_bands = :matched_group_bands WHERE key = :key")
    .run({
      match_band: matchBand ?? null,
      matched_group_bands: matchedGroupBands === undefined ? null : JSON.stringify(matchedGroupBands),
      key,
    });
  if (Number(result.changes) === 0) {
    throw new Error(`gigradar store: setMatchBand: no gig with key "${key}"`);
  }
}

/**
 * rank-buckets epic, rank-bucket-filter-and-confirm-everywhere story. The
 * real confirm/override write path -- the owner accepting an AI
 * suggestion or manually reassigning a gig's bucket for ONE group. Reads
 * the gig's current `matched_rank_buckets` map, replaces just that one
 * group's entry, and writes the whole map back -- every OTHER group's own
 * assignment is untouched. Deliberately does NOT also patch the flat
 * `rank_bucket` column here: that field is a scan-time snapshot the
 * runner re-derives on every scan, and `resolveDisplayRankBucket()`
 * (dashboard-filter.ts) already reads `matchedRankBuckets` directly for
 * the unscoped-view case, so there is no separate flat value that could
 * go stale between a confirm and the next scan. Throws if the key
 * doesn't exist, same convention as setStatus()/setTier().
 */
export function setRankBucket(key: string, groupId: string, assignment: RankBucketAssignment, opts: DbOption = {}): void {
  const db = opts.db ?? getDb();
  // Grill-pass fix: this read-modify-write must be atomic -- two confirm/
  // override calls for the SAME gig but DIFFERENT groups (e.g. two tabs
  // open on different group views) racing within the same window could
  // otherwise have the second UPDATE overwrite the whole column based on
  // a stale read, silently discarding the first group's just-confirmed
  // assignment. BEGIN IMMEDIATE serializes concurrent writers the same
  // way this codebase's other multi-statement writes already do (see
  // withTransaction()'s own doc comment).
  withTransaction(db, () => {
    const row = db.prepare("SELECT matched_rank_buckets FROM gigs WHERE key = :key").get({ key }) as { matched_rank_buckets: string | null } | undefined;
    if (!row) {
      throw new Error(`gigradar store: setRankBucket: no gig with key "${key}"`);
    }
    const current: Record<string, RankBucketAssignment> = row.matched_rank_buckets !== null ? JSON.parse(row.matched_rank_buckets) : {};
    current[groupId] = assignment;
    db.prepare("UPDATE gigs SET matched_rank_buckets = :matched_rank_buckets WHERE key = :key").run({
      matched_rank_buckets: JSON.stringify(current),
      key,
    });
  });
}

/** A scan only needs the prior decision, not the previous raw listing. */
export function getCompAnomaly(key: string, opts: DbOption = {}): CompAnomaly | undefined {
  const row = (opts.db ?? getDb()).prepare("SELECT comp_anomaly FROM gigs WHERE key = ?").get(key);
  return typeof row?.comp_anomaly === "string" ? JSON.parse(row.comp_anomaly) : undefined;
}

/** Update compensation and dependent scores atomically without marking a gig seen.
 * Queue claims read the current rate directly via privatePayPriority. */
export function setCompAnomaly(key: string, flag: CompAnomaly, opts: DbOption & { config: Config }) {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const gig = getGig(key, { db });
    if (!gig) throw new Error("Unknown gig");
    if (flag.source !== "manual" && gig.compAnomaly) return gig.compAnomaly;
    gig.compAnomaly = flag;
    gig.rate = flag.correctedRate ?? flag.originalRate;
    db.prepare("UPDATE gigs SET comp_anomaly=?, rate_min=?, rate_max=?, rate_unit=? WHERE key=?").run(
      JSON.stringify(flag), gig.rate.min ?? null, gig.rate.max ?? null, gig.rate.unit, key,
    );
    rescoreStoredGig(gig, opts.config, db);
    return flag;
  });
}

/**
 * Ranks a stored gig again after its posting changed (pay, text, engagement
 * type, location): rank buckets set by rule, the group match (tier, score,
 * band), the queue's pay and the priority level, unless the owner set it.
 * `gig` already carries the new values; the caller stores them first.
 */
function rescoreStoredGig(gig: StoredGig, config: Config, db: DatabaseSync): void {
  const { sources, groups } = config;
  const ids = sources?.find(s => s.id === gig.sourceId)?.groupIds;
  const scoped = groups.filter(g => !ids || ids.includes(g.id));
  const populations: Record<string, number[]> = {};
  const buckets = { ...gig.matchedRankBuckets };
  for (const group of scoped) {
    if (group.tierScoring?.kind === "percentile") populations[group.id] = listGroupScores(group.id, { db });
    if (group.rankBuckets?.length && buckets[group.id]?.source !== "manual") {
      const { bucket } = assignRankBucket(gig, group.rankBuckets);
      buckets[group.id] = { bucket, source: "rule", confirmed: true };
    }
  }
  const { matchedGroupIds } = rematchGroups(gig, config, { db, populations });
  db.prepare("UPDATE gigs SET matched_rank_buckets=?, rank_bucket=? WHERE key=?").run(
    JSON.stringify(buckets), JSON.stringify(buckets[scoped[0]?.id ?? ""]) ?? null, gig.key,
  );
  refreshQueuePay(db, gig.key, effectiveAnnualPostedPay(gig));
  if (gig.priorityLevelSource !== "manual") {
    setPriorityLevel(gig.key, { ...assignPriorityLevel({ ...gig, matchedGroupIds }, config), source: "rule" }, { db });
  }
}

/**
 * A gig never scored (no tier, no group tier, no fit score) is scored now from what is
 * stored (#749), so no submit path judges it as unscored: a red word in its
 * title or known pay under a private floor counts before anything is sent.
 * Returns the gig as stored afterwards; a scored gig, or one with no group to
 * score it against, is returned unchanged.
 */
export function scoreUnscoredGig(gig: StoredGig, config: Config, opts: DbOption = {}): StoredGig {
  if (gig.tier !== undefined || gig.matchScore !== undefined || Object.keys(gig.matchedGroupTiers ?? {}).length || !config.groups?.length) return gig;
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    rescoreStoredGig(gig, config, db);
    return getGig(gig.key, { db })!;
  });
}

/** Posting details an agent read on the live page (#657). Each one given replaces the stored value. */
export interface GigPosting {
  pay?: NonNullable<Gig["rate"]>;
  description?: string;
  engagementType?: NonNullable<Gig["employmentType"]>;
  location?: string;
}

/** `gig` with the posting's details in place. Pure: for a gig that is not stored. */
export function withPosting<T extends Gig>(gig: T, posting: GigPosting): T {
  const description = posting.description?.trim() ? posting.description : undefined;
  return {
    ...gig,
    ...(posting.pay && { rate: posting.pay }),
    ...(description !== undefined && { description, assessment: "full" as const }),
    ...(posting.engagementType && { employmentType: posting.engagementType }),
    ...(posting.location?.trim() && { location: posting.location.trim() }),
  };
}

/**
 * Saves posting details an agent read on the live page (#657) and ranks the
 * gig again, so a submit check decides on what the page says. Pay learned
 * this way clears the unknown-pay marker and goes through the same pay check
 * as a scanned figure (#749): a doubtful one is flagged "check pay", a sound
 * one replaces a heuristic flag on the old figure. A minimum above the
 * maximum is refused. A pay figure the owner already judged (a manual pay
 * flag) is kept: resolve_comp_anomaly decides that one.
 * Returns the stored gig after the update; unchanged when nothing is new,
 * unless `rescore` asks to rank it again anyway.
 */
export function updateGigPosting(key: string, posting: GigPosting, opts: DbOption & { config: Config; rescore?: boolean }): StoredGig {
  const { pay } = posting;
  if (pay?.min != null && pay.max != null && pay.min > pay.max) throw new Error(`posting pay: min ${pay.min} is above max ${pay.max}`);
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const gig = getGig(key, { db });
    if (!gig) throw new Error(`Unknown gig: ${key}`);
    const keepPay = gig.compAnomaly?.source === "manual";
    const next = withPosting(gig, keepPay ? { ...posting, pay: undefined } : posting);
    const samePay = JSON.stringify(next.rate ?? null) === JSON.stringify(gig.rate ?? null);
    if (samePay && next.description === gig.description && next.employmentType === gig.employmentType && next.location === gig.location) {
      // Nothing new on the page; `rescore` still ranks a gig that was never scored.
      if (opts.rescore) {
        rescoreStoredGig(gig, opts.config, db);
        return getGig(key, { db })!;
      }
      return gig;
    }
    // Pay read on the page is checked like a scanned figure: a doubtful one is flagged,
    // a sound one replaces a heuristic flag on the old figure. A manual flag was kept above.
    const learnedPay = !samePay && !keepPay;
    const triggers = learnedPay && next.rate ? detectCompAnomaly(next, opts.config.apply?.payCheck) : [];
    if (triggers.length) {
      next.compAnomaly = flagCompAnomaly(next.rate!, triggers);
      db.prepare("UPDATE gigs SET comp_anomaly = ? WHERE key = ?").run(JSON.stringify(next.compAnomaly), key);
    } else if (learnedPay && gig.compAnomaly) {
      delete next.compAnomaly;
      db.prepare("UPDATE gigs SET comp_anomaly = NULL WHERE key = ?").run(key);
    }
    const details = { ...getPostingDetails(key, { db }), ...(learnedPay && { pay: next.rate }), ...(posting.engagementType && { engagementType: posting.engagementType }) };
    db.prepare("UPDATE gigs SET rate_min=?, rate_max=?, rate_unit=?, description=?, employment_type=?, location=?, assessment=?, posting_details=? WHERE key=?").run(
      next.rate?.min ?? null, next.rate?.max ?? null, next.rate?.unit ?? null, next.description ?? null,
      next.employmentType ?? null, next.location ?? null, next.assessment ?? null,
      Object.keys(details).length ? JSON.stringify(details) : null, key,
    );
    rescoreStoredGig(next, opts.config, db);
    return getGig(key, { db })!;
  });
}

/** Pay and engagement type an agent read on the live page (#657), kept across scans whose listing shows neither. */
export function getPostingDetails(key: string, opts: DbOption = {}): Pick<GigPosting, "pay" | "engagementType"> {
  const row = (opts.db ?? getDb()).prepare("SELECT posting_details FROM gigs WHERE key = ?").get(key) as { posting_details: string | null } | undefined;
  return row?.posting_details ? JSON.parse(row.posting_details) : {};
}

/**
 * The scanned gig with what an agent read on the live page filled in where
 * the listing shows nothing (#657): a board that posts no pay does not erase
 * pay learned from the employer's page. A figure the listing posts wins.
 */
export function withStoredPostingDetails<T extends Gig>(gig: T, details: Pick<GigPosting, "pay" | "engagementType">): T {
  const noFigure = gig.rate?.min == null && gig.rate?.max == null;
  return {
    ...gig,
    ...(noFigure && details.pay && { rate: details.pay }),
    ...(!gig.employmentType && details.engagementType && { employmentType: details.engagementType }),
  };
}

/** Drops the gig's pay flag, so its posted pay counts again. The caller matches the gig and sets its level again. */
export function clearCompAnomaly(gig: StoredGig, { db }: { db: DatabaseSync }): StoredGig {
  const cleared = { ...gig, compAnomaly: undefined };
  db.prepare("UPDATE gigs SET comp_anomaly = NULL WHERE key = ?").run(gig.key);
  refreshQueuePay(db, gig.key, effectiveAnnualPostedPay(cleared));
  return cleared;
}
