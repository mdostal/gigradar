import { listIssues, raiseIssue, resolveIssue } from "../notify/issues.js";
import { listBoardGigs } from "../store/gigs.js";
import type { DbOption } from "../store/index.js";
import type { Config, Gig, SourceConfig } from "../types.js";
import { jobgether } from "./jobgether.js";
import {
  matchBoardPreferencesExtractor,
  parseBoardPreferences,
  preferencesUrlsFor,
  readMatchBoardPages,
  type BoardPreferencesRaw,
  type MatchBoard,
} from "./match-board.js";
import { checkMatchBoardSetup, formatBoardSetupReport, type BoardSetupReport } from "./match-board-setup.js";
import { talenthop } from "./talenthop.js";

/** Every aggregator board with its own matching (PANT-1961). */
export const MATCH_BOARDS: readonly MatchBoard[] = [talenthop, jobgether];

export function getMatchBoard(sourceId: string): MatchBoard | undefined {
  return MATCH_BOARDS.find((board) => board.spec.id === sourceId);
}

export interface BoardSetupCheckInput {
  /** A saved preferences page. Omitted: the page is read live through the source's browser session. */
  preferencesHtml?: string;
  /** A saved matches page. Omitted: the board's gigs already in the store are scored, merged ones included. */
  matchesHtml?: string;
  /** Skip reading the preferences page (score check only). */
  skipPreferences?: boolean;
}

/** The issue title a board's setup findings are raised under (deduped on source + title). */
export function boardSetupIssueTitle(board: MatchBoard): string {
  return `${board.spec.label} setup differs from your config`;
}

/**
 * Runs the setup check for one board and records the outcome as an issue:
 * raised (a warning listing the settings to change) when anything is off,
 * resolved when the board is set up right. `config` may be the raw
 * (unresolved) document when nothing is read live; a live read needs the
 * source's session settings resolved. Neither is ever returned or logged.
 */
export async function runBoardSetupCheck(
  config: Pick<Config, "sources"> & Partial<Config>,
  sourceId: string,
  input: BoardSetupCheckInput = {},
  opts: DbOption & { now?: string; raise?: boolean } = {},
): Promise<BoardSetupReport> {
  const board = getMatchBoard(sourceId);
  if (!board) throw new Error(`"${sourceId}" is not a board with its own matching (known: ${MATCH_BOARDS.map((b) => b.spec.id).join(", ")}).`);
  const sourceCfg: SourceConfig = config.sources.find((s) => s.id === sourceId) ?? { id: sourceId, enabled: false };
  const preferencesUrl = preferencesUrlsFor(board.spec, sourceCfg)[0];

  let preferences: BoardPreferencesRaw | undefined;
  if (input.preferencesHtml !== undefined) {
    preferences = board.parsePreferencesPage(input.preferencesHtml);
  } else if (!input.skipPreferences) {
    const pages = await readMatchBoardPages<unknown[]>(board.spec, sourceCfg, preferencesUrlsFor(board.spec, sourceCfg), matchBoardPreferencesExtractor.script);
    const rows = pages.flat() as unknown[];
    preferences = rows.length > 0
      ? {
        settings: rows.flatMap((row) => parseBoardPreferences(row).settings),
        resumeText: rows.map((row) => parseBoardPreferences(row).resumeText).find((t) => t !== null) ?? null,
        resumeFile: rows.map((row) => parseBoardPreferences(row).resumeFile).find((f) => f !== null) ?? null,
      }
      : undefined;
  }

  const matches: Pick<Gig, "title" | "boardMatchScore">[] = input.matchesHtml !== undefined
    ? board.parseMatchesPage(input.matchesHtml)
    // Includes its listings merged into another source's gig, which carry
    // this board's score under that source's id.
    : listBoardGigs(sourceId, opts).map((gig) => ({
      title: gig.title,
      ...(gig.boardMatchSource === sourceId && gig.boardMatchScore !== undefined && { boardMatchScore: gig.boardMatchScore }),
    }));

  const report = checkMatchBoardSetup({
    sourceId,
    label: board.spec.label,
    ...(preferencesUrl && { preferencesUrl }),
    config,
    sourceCfg,
    ...(preferences && { preferences }),
    matches,
  });

  if (opts.raise !== false) {
    // Keyed on its own issue source, not `context.sourceId`: a successful
    // scan resolves every issue whose context names the source
    // (resolveIssuesForSource), and fetching fine says nothing about setup.
    const issueSource = `board-setup:${sourceId}`;
    const message = formatBoardSetupReport(report);
    for (const open of listIssues({ open: true }, opts)) {
      // Resolve a stale report so the open issue always lists today's findings.
      if (open.source === issueSource && (report.ok || open.message !== message)) resolveIssue(open.id, opts);
    }
    if (!report.ok) {
      await raiseIssue({
        severity: "warning",
        source: issueSource,
        title: boardSetupIssueTitle(board),
        message,
        context: { boardSourceId: sourceId, findings: report.findings },
      }, opts);
    }
  }
  return report;
}
