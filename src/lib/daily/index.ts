import { scamMarks } from "../forensics/screen.js";
// The daily brief (PANT-1910): per line of work, the best new opportunities
// of the day, the actions due from the owner, and what happened since
// yesterday. The dashboard's Today page and the MCP `get_daily_brief` tool
// both read it through `readDailyBrief()`.
//
// The top list is a stored snapshot, rebuilt by the scheduler when a new
// part of the day starts (`refreshDueDailyBriefs()`), so the list does not
// shuffle under the owner between refreshes. Actions and activity are read
// live: an answered question should leave the list at once.
import { getDailyBrief, saveDailyBrief } from "../store/daily-briefs.js";
import { listGigs, type DbOption } from "../store/gigs.js";
import type { GigStatus, StoredGig } from "../store/types.js";
import { lineResolver, listDailyActions, type DailyAction } from "./actions.js";
import { listDailyActivity, type DailyActivity } from "./activity.js";
import { rankDailyPicks, type DailyPick } from "./brief.js";
import { companySlotMarks } from "../apply/company-slots.js";
import { readBoardCare } from "../accounts/board-care/index.js";
import type { BoardCareBrief } from "../accounts/board-care/brief.js";
import { localDay, localDayStartMs, previousDay, readDailyConfig, refreshSlot, type WorkLine } from "./settings.js";

export type { DailyAction, DailyActionKind } from "./actions.js";
export { DAILY_ACTION_KINDS } from "./actions.js";
export type { DailyActivity, DailyActivityEntry } from "./activity.js";
export type { DailyPick } from "./brief.js";
export type { WorkLine } from "./settings.js";
export { readDailyConfig } from "./settings.js";

export interface DailyBriefOptions extends DbOption {
  now?: Date;
}

/** A pick, with where the gig stands now (it may have been applied to since the list was built). */
export interface DailyPickView extends DailyPick {
  /** The gig's current pipeline status, or null when it is no longer in the store. */
  currentStatus: GigStatus | null;
  /** True when the listing has since been taken down. */
  unavailable: boolean;
}

export interface DailyBriefView {
  doNotContact?: string[];
  line: WorkLine;
  localDay: string;
  timezone: string;
  /** When the top list was built. */
  builtAt: string;
  /** False when no stored list exists yet for today and this one was built for the read, unsaved. */
  stored: boolean;
  /** How many times a day the list is rebuilt. */
  refreshesPerDay: number;
  top: DailyPickView[];
  actions: DailyAction[];
  /** Sent, replies and rejections since the start of yesterday. */
  activity: DailyActivity;
  /** #661: board care across every account (the same on every line); absent when it is off or no account is registered. */
  boardCare?: BoardCareBrief;
}

/** Board care never breaks the brief: a broken registry or store leaves the section out. */
function boardCareSection(config: unknown, opts: DailyBriefOptions): BoardCareBrief | undefined {
  if (typeof config !== "object" || config === null) return undefined;
  try {
    const view = readBoardCare(config as Record<string, unknown>, opts);
    // With no account in the registry there is nothing to care for.
    return view && view.rota.assignments.length + view.rota.paused.length > 0 ? view.brief : undefined;
  } catch (e) {
    console.warn("gigradar daily brief: board care section skipped:", e instanceof Error ? e.message : e);
    return undefined;
  }
}

function clock(config: unknown, now: Date) {
  const { lines, timezone, settings, dueRules, assessmentPolicy } = readDailyConfig(config);
  const day = localDay(now, timezone);
  // "New" means first seen since the start of yesterday: the overnight
  // build then still holds what arrived the day before.
  const newSinceMs = localDayStartMs(previousDay(day), timezone);
  return { lines, timezone, settings, dueRules, assessmentPolicy, day, newSinceMs, slot: refreshSlot(now, timezone, settings.refreshesPerDay) };
}

function buildPicks(gigs: StoredGig[], groupId: string, c: ReturnType<typeof clock>, now: Date, opts: DbOption = {}): DailyPick[] {
  return rankDailyPicks({ gigs, groupId, settings: c.settings, nowMs: now.getTime(), newSinceMs: c.newSinceMs, dbOption: opts, companySlots: companySlotMarks(opts) });
}

/**
 * The brief for one line. Returns undefined when `groupId` is not a
 * configured group. Writes nothing: with no stored list for today it ranks
 * one for this read and says so (`stored: false`).
 */
export function readDailyBrief(config: unknown, groupId: string, opts: DailyBriefOptions = {}): DailyBriefView | undefined {
  const now = opts.now ?? new Date();
  const db = { db: opts.db };
  const c = clock(config, now);
  const line = c.lines.find((l) => l.id === groupId);
  if (!line) return undefined;

  const gigs = listGigs({}, db);
  const byKey = new Map(gigs.map((g) => [g.key, g]));
  const stored = getDailyBrief<DailyPick[]>(c.day, groupId, db);
  const picks = stored?.content ?? buildPicks(gigs, groupId, c, now, db);
  const doNotContact = [...new Set(scamMarks(db).map(m => [m.person, m.company].filter(Boolean).join(" at ")).filter(Boolean))];
  const linesOf = lineResolver(gigs, c.lines);

  const raw = config as Pick<import("../types.js").Config, "schedulingPolicy" | "autoFire"> | null | undefined;
  const care = boardCareSection(config, { now, db: opts.db });
  return {
    line,
    ...(doNotContact.length ? { doNotContact } : {}),
    localDay: c.day,
    timezone: c.timezone,
    builtAt: stored?.builtAt ?? now.toISOString(),
    stored: stored !== undefined,
    refreshesPerDay: c.settings.refreshesPerDay,
    top: picks.map((p) => {
      const gig = byKey.get(p.gigKey);
      return { ...p, currentStatus: gig?.status ?? null, unavailable: Boolean(gig?.unavailableSince) };
    }),
    actions: listDailyActions({ groupId, lines: c.lines, dueRules: c.dueRules, assessmentPolicy: c.assessmentPolicy, timezone: c.timezone, now, gigs, schedulingApproval: raw?.schedulingPolicy?.mode !== "manual" && !raw?.autoFire?.killSwitch }, db),
    activity: listDailyActivity({ sinceMs: c.newSinceMs, gigs, inLine: (key) => linesOf(key).includes(groupId) }, db),
    ...(care ? { boardCare: care } : {}),
  };
}

/** The brief for every configured line, in config order. */
export function readDailyBriefs(config: unknown, opts: DailyBriefOptions = {}): DailyBriefView[] {
  return readDailyConfig(config).lines.flatMap((l) => readDailyBrief(config, l.id, opts) ?? []);
}

/**
 * The scheduler's step: rebuilds each line's list when today has none yet,
 * or when a new part of the day has started since it was built. Called
 * every minute, it does work at most `refreshesPerDay` times a day per
 * line. Returns the ids of the lines it rebuilt.
 */
export function refreshDueDailyBriefs(config: unknown, opts: DailyBriefOptions = {}): string[] {
  const now = opts.now ?? new Date();
  const c = clock(config, now);
  const due = c.lines.filter((l) => {
    const stored = getDailyBrief(c.day, l.id, { db: opts.db });
    return !stored || stored.slot < c.slot;
  });
  if (due.length === 0) return [];
  const gigs = listGigs({}, { db: opts.db });
  for (const line of due) {
    saveDailyBrief({ localDay: c.day, groupId: line.id, slot: c.slot, builtAt: now.toISOString(), content: buildPicks(gigs, line.id, c, now, { db: opts.db }) }, { db: opts.db });
  }
  return due.map((l) => l.id);
}
