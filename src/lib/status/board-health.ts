// Board health (#506): one light per configured board per day, under rules
// that never show green without evidence. A headless scan says nothing
// about a signed-in board (RULE 0), so a signed-in board is green only on
// a visit an agent attests it worked in the visible T3 tab
// (`record_board_worked`); a public board is green on a headless read the
// source says was complete. Pure over injected readers: no browser, no
// writes. A reader that throws turns its board into `no-data` with a cause
// and one warning; the model itself never throws.
import { Cron } from "croner";
import type { PlatformDescriptor } from "../accounts/platforms.js";
import { platformForSource } from "../accounts/platforms.js";
import { zonedTimeToUtc } from "../apply/zoned-time.js";
import type { StoredSourceRun } from "../store/source-runs.js";

export type BoardLight = "worked" | "partial" | "not-worked" | "not-yet" | "no-data";
export type BoardFix = "open-in-t3-tab" | "retry-source";

/** Why a gig is held on purpose: an employer's cap or slot, a date it waits for, or the owner's own hold. */
export type HeldKind = "employer-cap" | "date" | "owner";

/** A coverage gig held on purpose (#565): not unworked, not done. */
export interface HeldGig {
  gigKey: string;
  title: string;
  company: string | null;
  kind: HeldKind;
  reason: string;
  /** When the hold lifts (ISO), or null when nothing dates it. */
  releaseAt: string | null;
}

/** A board's coverage gigs split three ways (#565). */
export interface BoardCounts {
  /** Open coverage gigs nobody has worked and nothing holds. */
  unworked: number;
  /** Open coverage gigs held on purpose. */
  held: number;
  /** Coverage gigs applied to, or archived or ignored by the owner. */
  done: number;
}

/** A configured board: a registry platform and the enabled sources that read it. */
export interface BoardInput {
  platform: PlatformDescriptor;
  sourceIds: readonly string[];
  /** The platform has a sign-in page, or a source on it needs auth. */
  signedIn: boolean;
}

export interface BoardHealth {
  platformId: string;
  label: string;
  sourceIds: string[];
  signedIn: boolean;
  light: BoardLight;
  fullyWorked: boolean;
  cause: string;
  /** What fixes it; null when nothing does. */
  fix: BoardFix | null;
  /** Most listings one run or visit that day read. */
  crawled: number;
  /** Applications sent that day to gigs from this board. */
  applied: number;
  /** Open leveled gigs, or green gigs without configured levels, that nothing holds. */
  openCoverage: number;
  counts: BoardCounts;
  /** The held gigs, each with its reason and release date. */
  held: HeldGig[];
  evidence: "agent-attested" | "headless" | null;
}

export interface BoardHealthReaders {
  /** Rows (runs and visits) for these source ids within `[since, until)`. */
  runs(sourceIds: readonly string[], since: string, until: string): StoredSourceRun[];
  /** Whether any row at all exists for these source ids. */
  hasAnyRun(sourceIds: readonly string[]): boolean;
  /** Open coverage gigs on these sources: `new`, available, eligible, not already applied to, not held. */
  openCoverage(sourceIds: readonly string[]): number | { label: string; count: number }[];
  /** Open coverage gigs on these sources held on purpose. None when absent. */
  held?(sourceIds: readonly string[]): HeldGig[];
  /** Coverage gigs on these sources already worked: applied to, archived or ignored. 0 when absent. */
  done?(sourceIds: readonly string[]): number;
  /** Applications sent within `[since, until)` to gigs from these sources. */
  applied(sourceIds: readonly string[], since: string, until: string): number;
}

export interface BoardHealthOptions {
  now: string | Date | number;
  timeZone: string;
  /** `Config.schedule`, the scan cron. */
  schedule?: string;
  boards: readonly BoardInput[];
  readers: BoardHealthReaders;
}

export interface BoardHealthReport {
  day: string;
  timeZone: string;
  boards: BoardHealth[];
  warnings: string[];
}

/** The source id a platform-only visit is stored under. */
export function platformVisitSourceId(platformId: string): string {
  return `platform:${platformId}`;
}

/** The owner's local day (YYYY-MM-DD) for an instant. */
export function localDay(at: string | Date | number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));
}

export function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** When the scan schedule first fires within `[start, end)`, or null. */
function firstScan(schedule: string | undefined, timeZone: string, start: string, end: string): number | null {
  if (!schedule?.trim()) return null;
  try {
    const next = new Cron(schedule, { timezone: timeZone }).nextRun(new Date(Date.parse(start) - 1));
    return next && next.getTime() < Date.parse(end) ? next.getTime() : null;
  } catch {
    return null;
  }
}

/**
 * Boards from the configured sources: each enabled source maps to its
 * registry platform. `authOf` gives a source's registered auth.
 */
export function configuredBoards(
  sources: readonly { id: string; enabled: boolean; kind?: string }[],
  authOf: (sourceId: string) => string | undefined,
  platformOf: (sourceId: string) => PlatformDescriptor = platformForSource,
): BoardInput[] {
  const boards = new Map<string, { platform: PlatformDescriptor; sourceIds: string[]; signedIn: boolean }>();
  for (const source of sources) {
    // A mailbox is read by the inbox sweep, never scanned as a board.
    if (!source.enabled || source.kind === "imap-mailbox") continue;
    const platform = platformOf(source.id);
    const board = boards.get(platform.id) ?? { platform, sourceIds: [], signedIn: Boolean(platform.signInUrl) };
    board.sourceIds.push(source.id);
    const auth = authOf(source.id);
    if (auth !== undefined && auth !== "none") board.signedIn = true;
    boards.set(platform.id, board);
  }
  return [...boards.values()];
}

/** " · 2 held, next release 2026-12-30", or "" with nothing held. */
function heldNote(held: readonly HeldGig[]): string {
  if (held.length === 0) return "";
  const next = held.map((g) => g.releaseAt).filter((at): at is string => at !== null).sort()[0];
  return ` · ${held.length} held` + (next ? `, next release ${next.slice(0, 10)}` : "");
}

const NO_COUNTS: BoardCounts = { unworked: 0, held: 0, done: 0 };

function boardHealth(board: BoardInput, start: string, end: string, nowMs: number, firstScanAt: number | null, readers: BoardHealthReaders): BoardHealth {
  const ids = [...board.sourceIds, platformVisitSourceId(board.platform.id)];
  const base = {
    platformId: board.platform.id,
    label: board.platform.label,
    sourceIds: [...board.sourceIds],
    signedIn: board.signedIn,
  };
  const result = (light: BoardLight, cause: string, fix: BoardFix | null, rest: Partial<BoardHealth> = {}): BoardHealth => ({
    ...base, light, fullyWorked: false, cause, fix, crawled: 0, applied: 0, openCoverage: 0,
    counts: { ...NO_COUNTS }, held: [], evidence: null, ...rest,
  });
  const retry: BoardFix = board.signedIn ? "open-in-t3-tab" : "retry-source";

  if (!readers.hasAnyRun(ids)) return result("no-data", "No scan or visit has read this board yet", retry);

  const rows = readers.runs(ids, start, end);
  const visits = rows.filter((r) => r.attestedBy === "agent" && r.outcome === "ok");
  const headless = rows.filter((r) => r.attestedBy !== "agent");
  const crawled = Math.max(0, ...rows.map((r) => (r.attestedBy === "agent" ? r.listingsSeen : r.fetched) ?? 0));
  const coverage = readers.openCoverage(board.sourceIds);
  const openCoverage = Array.isArray(coverage) ? coverage.reduce((sum, l) => sum + l.count, 0) : coverage;
  const held = readers.held?.(board.sourceIds) ?? [];
  const counts = {
    crawled, applied: readers.applied(board.sourceIds, start, end), openCoverage, held,
    counts: { unworked: openCoverage, held: held.length, done: readers.done?.(board.sourceIds) ?? 0 },
  };
  const note = heldNote(held);

  // Held gigs never keep a board from fully worked: only unworked ones do.
  const worked = (evidence: BoardHealth["evidence"]): BoardHealth => {
    if (Array.isArray(coverage)) {
      const breakdown = coverage.map(l => `${l.label}: ${l.count}`).join(", ");
      return result("worked", (openCoverage ? "Open" : "Worked") + " · " + breakdown + note, null,
        { ...counts, fullyWorked: openCoverage === 0, evidence });
    }
    return openCoverage === 0
      ? result("worked", "Worked" + note, null, { ...counts, fullyWorked: true, evidence })
      : result("worked", `${openCoverage} open green gig${openCoverage === 1 ? "" : "s"} to work` + note, null, { ...counts, evidence });
  };

  if (visits.length > 0) return worked("agent-attested");

  const ok = headless.filter((r) => r.outcome === "ok");
  if (board.signedIn) {
    // RULE 0: a headless result alone never turns a signed-in board green.
    if (ok.length > 0 || headless.some((r) => r.outcome === "partial")) {
      return result("partial", "Read headless only. Open it in the T3 tab", "open-in-t3-tab", { ...counts, evidence: "headless" });
    }
  } else {
    if (ok.some((r) => r.complete === true)) return worked("headless");
    if (ok.length > 0 && ok.every((r) => r.complete === null)) {
      return result("partial", "The source can't tell whether it read every page", "retry-source", { ...counts, evidence: "headless" });
    }
    if (ok.length > 0 || headless.some((r) => r.outcome === "partial")) {
      return result("partial", "Not every page was read", "retry-source", { ...counts, evidence: "headless" });
    }
  }

  if (headless.length > 0) {
    const cause = board.signedIn
      ? "Not worked in the T3 tab today. Open it in the T3 tab"
      : "Every scan today failed";
    return result("not-worked", cause, retry, { ...counts, evidence: board.signedIn ? null : "headless" });
  }

  const today = nowMs >= Date.parse(start) && nowMs < Date.parse(end);
  if (nowMs < Date.parse(start) || (today && (firstScanAt === null || nowMs < firstScanAt))) {
    return result("not-yet", "Not scanned yet today", null, counts);
  }
  return result("not-worked", board.signedIn ? "Not worked in the T3 tab. Open it in the T3 tab" : "Not read that day", retry, counts);
}

/**
 * One light per board for `day` (YYYY-MM-DD, the owner's local day in
 * `timeZone`).
 *
 * - `worked`: an attested T3-tab visit that day; for a public board also a
 *   headless `ok` run with `complete = 1`.
 * - `partial`: a signed-in board read headless only, or a public board read
 *   without a complete read (`complete` 0 or unknown, or a `partial` run).
 * - `not-worked`: only failed, headless-blocked or needs-sign-in runs and no
 *   visit, or a past day with nothing at all.
 * - `not-yet`: today, before the scan schedule first fires, with nothing yet.
 * - `no-data`: no row for the board at all.
 *
 * `fullyWorked` needs a `worked` light (so a complete read or a visit) and
 * no unworked coverage gigs; an unknown completeness is never fully worked.
 * Held gigs (an employer cap or slot, a date hold, the owner's hold) are
 * counted and listed apart and never count against it, so a board whose
 * only open gigs are held is fully worked with a "held" note in its cause.
 */
export function getBoardHealth(day: string, opts: BoardHealthOptions): BoardHealthReport {
  const start = zonedTimeToUtc(`${day}T00:00`, opts.timeZone);
  const end = zonedTimeToUtc(`${nextDay(day)}T00:00`, opts.timeZone);
  const nowMs = new Date(opts.now).getTime();
  const firstScanAt = firstScan(opts.schedule, opts.timeZone, start, end);
  const warnings: string[] = [];
  const boards = opts.boards.map((board) => {
    try {
      return boardHealth(board, start, end, nowMs, firstScanAt, opts.readers);
    } catch {
      warnings.push(`Board health for ${board.platform.label} could not be read. Check its scan history.`);
      return {
        platformId: board.platform.id, label: board.platform.label, sourceIds: [...board.sourceIds], signedIn: board.signedIn,
        light: "no-data" as const, fullyWorked: false, cause: "Its scan history could not be read",
        fix: (board.signedIn ? "open-in-t3-tab" : "retry-source") as BoardFix,
        crawled: 0, applied: 0, openCoverage: 0, counts: { ...NO_COUNTS }, held: [], evidence: null,
      };
    }
  });
  // One warning however many boards failed.
  const warning = warnings.length > 1 ? `${warnings.length} boards' health could not be read. Check their scan history.` : warnings[0];
  return { day, timeZone: opts.timeZone, boards, warnings: warning ? [warning] : [] };
}
