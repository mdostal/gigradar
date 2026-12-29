import { stuckAssessment } from "../../lib/apply/stuck-assessment.js";
import { getDb } from "../../lib/store/db.js";
import { workFor, type WorkState } from "../../lib/store/stuck-work.js";
import type { Config } from "../../lib/types.js";
// Data the three MCP Apps render (PANT-1557, story 4 of the T3 epic; see
// docs/t3-integration.md's "MCP Apps" section). Each open_* tool returns one
// of these views as structuredContent, and the app re-calls the same tool
// (read-only, so T3 never asks) to refresh after a write.
//
// Thin client of the story 3 tool functions and src/lib: no gating, tiering
// or reason rewriting here. The shapes are slimmed for an iframe payload:
// rows drop `raw` and the full description; the gig view keeps the
// description but never `raw` (an arbitrary scraped payload).
//
// Config reads are readRawConfig() only. Nothing here resolves a secret.
import { displayLevels, extractRankBucketLabels, resolvePrimaryGroupId } from "../../lib/config/raw-config-views.js";
import { readRawConfig } from "../../lib/config/save.js";
import { resolveDisplayBand, resolveDisplayRankBucket, resolveDisplayTier } from "../../lib/gigs/display-filter.js";
import { getDraft, listDrafts } from "../../lib/store/drafts.js";
import { getGig, listGigs } from "../../lib/store/gigs.js";
import { listIssues, type StoredIssue } from "../../lib/notify/issues.js";
import type { StuckItem } from "../../lib/apply/stuck.js";
import type { BoardHealthReport, BoardLight } from "../../lib/status/board-health.js";
import { getInterviewPrep } from "../../lib/store/prep.js";
import type { DraftStatus, GigStatus, StoredGig } from "../../lib/store/types.js";
import type { MatchBand, RankBucketAssignment, ScamAlertSummary, Tier } from "../../lib/types.js";
import { evaluateScamAlertGate, getCounterpartyVerificationForGig } from "../../lib/forensics/counterparty-vet.js";
import { scamAlertBadge, type ScamAlertBadge } from "../../lib/forensics/scam-alert-badge.js";
import { getDraftView, type DraftView } from "../tools/drafts.js";
import { gateViewFor, queryGigs, statusSummary, type GateView, type ListGigsArgs } from "../tools/gigs.js";
import { notFound } from "../tool-kit.js";
import { payMarkers } from "../../lib/matching/pay-unknown.js";

/**
 * The Ignore strip's generic reason chips (PANT-3100). The owner's own
 * reasons come from config `ignoreReasons` and follow these; nothing
 * owner-specific belongs here.
 */
export const CORE_IGNORE_REASONS = [
  "Not a fit",
  "Pay or terms don't work",
  "Location or hours don't work",
  "Already applied elsewhere",
  "Posting closed",
  "Other",
] as const;

/** Core chips, then config `ignoreReasons` (trimmed, non-blank, de-duplicated). */
export function ignoreReasonChips(raw: Record<string, unknown>): string[] {
  const extra = Array.isArray(raw.ignoreReasons) ? raw.ignoreReasons : [];
  const chips: string[] = [...CORE_IGNORE_REASONS];
  for (const r of extra) {
    const text = typeof r === "string" ? r.trim() : "";
    if (text && !chips.includes(text)) chips.push(text);
  }
  return chips;
}

/** A shortlist table holds at most this many rows; the rest is reported as `truncatedFrom`. */
export const SHORTLIST_ROW_LIMIT = 200;

type Levels = ReturnType<typeof displayLevels>;

function levelFields(g: StoredGig, levels: Levels) {
  const level = levels.find(l => l.id === g.priorityLevel);
  return { levelId: level?.id ?? null, levelLabel: level?.label ?? null, levelIndex: level?.index ?? null };
}

export interface ShortlistRow extends ReturnType<typeof levelFields> {
  key: string;
  title: string;
  company: string | null;
  sourceId: string;
  url: string;
  tier: Tier | null;
  band: MatchBand;
  rankBucket: RankBucketAssignment | null;
  status: GigStatus;
  matchScore: number | null;
  /** The board's own match score (0-100) for boards that rank jobs themselves (PANT-1961); display only. */
  boardMatchScore: number | null;
  /** The board that gave `boardMatchScore` (differs from `sourceId` for a merged listing). */
  boardMatchSource: string | null;
  compAnomaly?: StoredGig["compAnomaly"];
  scamAlert?: ScamAlertSummary;
  /** The badge the app shows for `scamAlert` (same text and tone as the dashboard). */
  scamBadge?: ScamAlertBadge;
  rate: StoredGig["rate"] | null;
  /** The listing posts no pay figure (#657); `band` reads in-band for such a gig, so this is the marker to show. */
  payUnknown?: true;
  /** A full-time role with unknown pay: a fractional pitch candidate (flag only). */
  fractionalPitch?: true;
  weeklyHours: number | null;
  remote: boolean | null;
  firstSeen: string;
  draftStatus: DraftStatus | null;
  pick: boolean;
}

export interface ShortlistArgs {
  levelId?: string;
  view?: "today" | "all";
  groupId?: string;
  tier?: Tier;
  status?: GigStatus;
  search?: string;
  rankBucket?: string;
}

export interface ShortlistView {
  levels: Levels;
  view: "today" | "all";
  filters: ShortlistArgs;
  groupId: string | null;
  groups: { id: string; label: string }[];
  rankBuckets: string[];
  /** Reason chips for the Ignore strip: core presets, then config `ignoreReasons`. */
  ignoreReasons: string[];
  glance: {
    tierCounts: Record<Tier | "none", number>;
    newCount: number;
    openIssues: number;
    lastScanLabel: string;
    sourcesLabel: string;
    profileLabel: string;
  };
  rows: ShortlistRow[];
  total: number;
  truncatedFrom: number | null;
}

function configGroups(raw: Record<string, unknown>): { id: string; label: string }[] {
  const groups = Array.isArray(raw.groups) ? raw.groups : [];
  return groups.flatMap((g) => {
    if (!g || typeof g !== "object") return [];
    const { id, label } = g as { id?: unknown; label?: unknown };
    if (typeof id !== "string") return [];
    return [{ id, label: typeof label === "string" ? label : id }];
  });
}

/** The gig's counterparty warning and its badge, or nothing when there is no warning. */
function scamFields(g: StoredGig): { scamAlert?: ScamAlertSummary; scamBadge?: ScamAlertBadge } {
  const scamAlert = evaluateScamAlertGate(getCounterpartyVerificationForGig(g)).warning ?? undefined;
  return scamAlert ? { scamAlert, scamBadge: scamAlertBadge(scamAlert) } : {};
}

function toRow(g: StoredGig, levels: Levels, groupId: string | undefined, rankGroupId: string | undefined, drafts: Map<string, DraftStatus>, picks: Set<string>): ShortlistRow {
  return {
    ...levelFields(g, levels),
    key: g.key,
    title: g.title,
    company: g.company ?? null,
    sourceId: g.sourceId,
    url: g.url,
    tier: resolveDisplayTier(g, groupId) ?? null,
    band: resolveDisplayBand(g, groupId),
    rankBucket: resolveDisplayRankBucket(g, rankGroupId) ?? null,
    status: g.status,
    matchScore: (groupId ? g.matchedGroupScores?.[groupId] : undefined) ?? g.matchScore ?? null,
    boardMatchScore: g.boardMatchScore ?? null,
    boardMatchSource: g.boardMatchScore !== undefined ? g.boardMatchSource ?? g.sourceId : null,
    ...(g.compAnomaly ? { compAnomaly: g.compAnomaly } : {}),
    ...scamFields(g),
    rate: g.rate ?? null,
    ...payMarkers(g),
    weeklyHours: g.weeklyHours ?? null,
    remote: g.remote ?? null,
    firstSeen: g.firstSeen,
    draftStatus: drafts.get(g.key) ?? null,
    pick: picks.has(g.key),
  };
}

/** The Shortlist app's payload: glance header, rank-bucket labels and the filtered rows (picks first in the today view). */
export async function shortlistView(args: ShortlistArgs = {}, nowMs: number = Date.now()): Promise<ShortlistView> {
  const view = args.view ?? "today";
  const raw = readRawConfig();
  const listArgs: ListGigsArgs = {
    view,
    groupId: args.groupId,
    tier: args.tier,
    status: args.status,
    search: args.search,
    rankBucket: args.rankBucket,
  };
  const { picks, gigs } = queryGigs(listArgs, nowMs);
  const pickKeys = new Set(picks.map((g) => g.key));
  // Today: picks lead, in their ranked order, then everything else as listed.
  const ranked = view === "today" ? [...picks, ...gigs.filter((g) => !pickKeys.has(g.key))] : gigs;

  const levels = displayLevels(raw);
  const ordered = levels.length && args.levelId
    ? ranked.filter(g => levelFields(g, levels).levelId === (args.levelId === "_none" ? null : args.levelId))
    : ranked;
  const drafts = new Map(listDrafts().map((d) => [d.gigKey, d.status]));
  const rankGroupId = args.groupId ?? resolvePrimaryGroupId(raw);
  const allInGroup = listGigs(args.groupId ? { groupId: args.groupId } : {});
  const tierCounts: Record<Tier | "none", number> = { green: 0, yellow: 0, red: 0, none: 0 };
  let newCount = 0;
  for (const g of allInGroup) {
    tierCounts[resolveDisplayTier(g, args.groupId) ?? "none"]++;
    if (g.status === "new") newCount++;
  }
  const summary = await statusSummary(args.groupId);

  return {
    view,
    levels,
    filters: args,
    groupId: args.groupId ?? null,
    groups: configGroups(raw),
    rankBuckets: extractRankBucketLabels(raw, rankGroupId),
    ignoreReasons: ignoreReasonChips(raw),
    glance: {
      tierCounts,
      newCount,
      openIssues: listIssues({ open: true }).length,
      lastScanLabel: summary.lastScanLabel,
      sourcesLabel: summary.sourcesLabel,
      profileLabel: summary.profileLabel,
    },
    rows: ordered.slice(0, SHORTLIST_ROW_LIMIT).map((g) => toRow(g, levels, args.groupId, rankGroupId, drafts, pickKeys)),
    total: ordered.length,
    truncatedFrom: ordered.length > SHORTLIST_ROW_LIMIT ? ordered.length : null,
  };
}

export interface GigDetailView {
  levels: Levels;
  gig: Omit<StoredGig, "raw" | "priorityLevel" | "priorityLevelSource" | "priorityReasons" | "unleveledCause"> & ReturnType<typeof levelFields>;
  tier: Tier | null;
  band: MatchBand;
  gate: GateView | null;
  rankBuckets: string[];
  rankBucket: RankBucketAssignment | null;
  rankGroupId: string | null;
  /** Reason chips for the Ignore strip: core presets, then config `ignoreReasons`. */
  ignoreReasons: string[];
  draftStatus: DraftStatus | null;
  prep: ReturnType<typeof getInterviewPrep> | null;
  scamAlert?: ScamAlertSummary;
  scamBadge?: ScamAlertBadge;
}

/** The Gig detail app's payload: the gig (no `raw`), its per-rule gate verdict, rank bucket, draft status and prep packet. */
export function gigDetailView(key: string, groupId?: string): GigDetailView {
  const found = getGig(key);
  if (!found) throw notFound("open_gig", "gig", key);
  const { raw: _raw, priorityLevel, priorityLevelSource, priorityReasons, unleveledCause, ...gig } = found;
  const rawConfig = readRawConfig();
  const levels = displayLevels(rawConfig);
  const rankGroupId = groupId ?? resolvePrimaryGroupId(rawConfig) ?? null;
  return {
    levels,
    gig: { ...gig, ...levelFields(found, levels) },
    tier: resolveDisplayTier(found, groupId) ?? null,
    band: resolveDisplayBand(found, groupId),
    gate: gateViewFor(found, groupId),
    rankBuckets: rankGroupId ? extractRankBucketLabels(rawConfig, rankGroupId) : [],
    rankBucket: resolveDisplayRankBucket(found, rankGroupId ?? undefined) ?? null,
    rankGroupId,
    ignoreReasons: ignoreReasonChips(rawConfig),
    draftStatus: getDraft(key)?.status ?? null,
    prep: getInterviewPrep(key) ?? null,
    ...scamFields(found),
  };
}

export interface DraftReviewView {
  draft: DraftView | null;
  gigKey: string;
  /** Cover text plus each answer, ready to paste into the job site. */
  copyText: string;
}

/** Formats a draft's cover text and answers as one paste-ready block. */
export function copyReadyText(draft: Pick<DraftView, "content">): string {
  const parts = [draft.content.coverText.trim()];
  for (const [question, answer] of Object.entries(draft.content.answers ?? {})) {
    parts.push(`${question}\n${answer}`);
  }
  return parts.filter((p) => p.length > 0).join("\n\n");
}

/** The Draft review app's payload. `draft` is null when the gig has no draft yet (the app offers Generate draft). */
export function draftReviewView(key: string): DraftReviewView {
  if (!getDraft(key)) {
    if (!getGig(key)) throw notFound("open_draft", "gig or draft", key);
    return { draft: null, gigKey: key, copyText: "" };
  }
  const draft = getDraftView(key);
  return { draft, gigKey: key, copyText: copyReadyText(draft) };
}

/**
 * One stuck application as Today's band shows it (PANT-3098): the stuckCard
 * model (ui/components/stuckCard.js) joined with its gig for display. Store
 * fields only: no page text, so the row density carries no third-party text.
 */
export interface TodayStuckItem {
  questionId?: string;
  issueId: string;
  kind: "stuck-application";
  gigKey: string;
  state: WorkState;
  episodeId: string;
  blockerReason: string;
  declineAssessment?: boolean;
  action: string;
  reason: string;
  applyPlatform: string | null;
  foundOn: string | null;
  ageMs: number | null;
  role: string | null;
  company: string | null;
  /** False when the gig was deleted or deduped: the row shows the key and "Gig not found". */
  gigFound: boolean;
}

/** stuckCard's reason vocabulary for the detector's reasons; the rest pass through and show as "Blocked". */
const STUCK_REASON_FOR: Record<string, string> = {
  "needs-answer": "question",
  "form-tool-failure": "form-failed",
};

/**
 * Today's stuck band from the open issues currentIssues() derives (the same
 * listStuckApplications() episodes, so `count` equals open_today's
 * stuckCount). Read-only: never sweeps or writes.
 */
export function todayStuck(issues: StoredIssue[], now: number, config: Partial<Config> = {}) {
  const items = issues
    .filter((i) => i.context?.kind === "stuck-application")
    .map((issue): TodayStuckItem => {
      const c = issue.context as Record<string, unknown>;
      const gigKey = String(c.gigKey ?? "");
      const gig = gigKey ? getGig(gigKey) : undefined;
      const reason = String(c.reason ?? "");
      const work = workFor({ gigKey, episodeStartedAt: String(c.episodeStartedAt) });
      const state = work?.state ?? "stuck";
      const action = {
        stuck: "Ask the agent to reopen the form and fill in what it can.",
        reopened: "Clear the " + reason + " in the T3 tab, then press I cleared it.",
        "owner-cleared": "The agent is finishing the application.",
        refused: "Submission paused (" + work?.refusal_code + "). Ask the agent to recheck when it clears.",
        abandoned: "Abandoned", submitted: "Submitted",
      }[state];
      return {
        issueId: issue.id,
        ...stuckCardItem(c, now, gig),
        ...(reason === "assessment" && gig ? {
          declineAssessment: stuckAssessment(c as unknown as StuckItem, gig, config).verdict === "decline",
        } : {}),
        ...(work?.checkpoint_json ? { questionId: JSON.parse(work.checkpoint_json).questionId } : {}),
        state, action, episodeId: String(c.episodeStartedAt), blockerReason: reason,
      };
    });
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: config.profile?.timezone || "UTC" });
  const closed = getDb().prepare(`SELECT gig_key,episode_started_at,state,reason,updated_at FROM stuck_work
    WHERE state IN ('submitted','abandoned') AND updated_at BETWEEN ? AND ? ORDER BY updated_at DESC`)
    .all(new Date(now - 2*86400000).toISOString(), new Date(now).toISOString())
    .filter(row => day.format(Date.parse(String(row.updated_at))) === day.format(now))
    .map(row => ({
      gigKey: row.gig_key, episodeId: row.episode_started_at, state: row.state,
      role: getGig(String(row.gig_key))?.title,
      action: row.state === "submitted" ? "Submitted" : "Abandoned (" + row.reason + ")",
    }));
  return { count: items.length, items, closed, abandonReasons: config.apply?.stuckAbandonReasons ?? [] };
}

type StuckCardItem = Omit<TodayStuckItem, "issueId" | "episodeId" | "blockerReason" | "action" | "declineAssessment">;

/** One stuck episode (a StuckItem, or a stuck issue's context) as the stuckCard model, joined with its gig. */
function stuckCardItem(c: Record<string, unknown>, now: number, gig = c.gigKey ? getGig(String(c.gigKey)) : undefined): StuckCardItem {
  const gigKey = String(c.gigKey ?? "");
  const started = Date.parse(String(c.episodeStartedAt ?? c.since ?? ""));
  const reason = String(c.reason ?? "");
  return {
    kind: "stuck-application",
    gigKey,
    state: "stuck",
    reason: STUCK_REASON_FOR[reason] ?? reason,
    applyPlatform: typeof c.platformId === "string" ? c.platformId : null,
    foundOn: typeof c.discoveryBoard === "string" ? c.discoveryBoard : gig?.sourceId ?? null,
    ageMs: Number.isFinite(started) ? Math.max(0, now - started) : null,
    role: gig ? gig.title : gigKey,
    company: gig ? gig.company ?? null : "Gig not found",
    gigFound: !!gig,
  };
}

/** A Boards stuck card: the stuckCard model plus the episode it belongs to. */
export interface BoardsStuckItem extends StuckCardItem {
  episodeStartedAt: string;
}

/**
 * The Boards app (PANT-3107): every open stuck application, oldest first, as
 * full cards; the ones closed today; and one light per board from
 * getBoardHealth. `closedToday` stays empty until the stuck work state
 * (stuck_work, from the work-together story) exists: the detector alone
 * can't tell an abandoned episode from a finished one. Read-only: one
 * listStuckApplications() read and one getBoardHealth() call, no writes.
 */
export function boardsView(stuck: StuckItem[], health: BoardHealthReport, now: number) {
  const open: BoardsStuckItem[] = [...stuck]
    .sort((a, b) => a.episodeStartedAt.localeCompare(b.episodeStartedAt))
    .map((item) => ({ ...stuckCardItem(item as unknown as Record<string, unknown>, now), episodeStartedAt: item.episodeStartedAt }));
  const lights: Record<BoardLight, number> = { worked: 0, partial: 0, "not-worked": 0, "not-yet": 0, "no-data": 0 };
  for (const board of health.boards) lights[board.light]++;
  return {
    generatedAt: new Date(now).toISOString(),
    day: health.day,
    timeZone: health.timeZone,
    stuckCount: open.length,
    stuck: open,
    closedToday: [] as BoardsStuckItem[],
    lights,
    boards: health.boards,
    warnings: health.warnings,
  };
}
