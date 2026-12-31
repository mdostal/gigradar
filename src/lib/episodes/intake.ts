// Episodic intake run (PANT-2180): the Circleback sync and the git commit
// summaries configured under `Config.episodes`, followed by a consolidation
// pass that stages what the new episodes suggest. Shared by the scheduler's
// daily job and the MCP `sync_episodes` tool. Debrief mail is not read here:
// it arrives through the mail sweep (src/lib/store/inbox-followups.ts).
//
// Secrets: `episodes.circleback.apiKey` is an "env:VAR_NAME" reference in
// config.json. It is resolved here, through the one resolver
// (resolveEnvString), only for the request headers, and is never returned,
// stored or put in an error message.
import { sosiaOwnsCareerRecords } from "../sosia/switch.js";
import { resolveEnvString } from "../config/load.js";
import { getDefaultDataDir } from "../store/path.js";
import type { DbOption } from "../store/gigs.js";
import type { Config } from "../types.js";
import { syncCircleback, type CirclebackSyncResult } from "./circleback.js";
import { runConsolidation, type ConsolidationOwner, type ConsolidationRunResult } from "./consolidate.js";
import { syncGitEpisodes, type GitLogFn, type GitSyncResult } from "./git.js";

export interface EpisodeIntakeOptions extends DbOption {
  /** Which intake to run. Default: every one the config enables. */
  sources?: Array<"circleback" | "git">;
  /** Circleback: re-read every meeting, ignoring the cursor (a repair run). */
  full?: boolean;
  /** Skip the consolidation pass. */
  skipConsolidation?: boolean;
  /** Where Circleback markdown copies go. Default `<data dir>`; null keeps episodes in the database only. */
  dataDir?: string | null;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  gitLog?: GitLogFn;
  now?: string;
}

export interface EpisodeIntakeResult {
  circleback?: CirclebackSyncResult | { skipped: string };
  git?: GitSyncResult | { skipped: string };
  consolidation?: ConsolidationRunResult;
}

/** Who the owner is in meetings and mail: the configured names and emails, else the profile name. */
export function consolidationOwner(config: Pick<Config, "episodes" | "profile">): ConsolidationOwner {
  const names = config.episodes?.owner?.names?.length ? config.episodes.owner.names : [config.profile.name].filter(Boolean);
  return { names, emails: config.episodes?.owner?.emails ?? [] };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message.split("\n")[0]! : String(error);
}

/**
 * Runs each enabled intake, then consolidates. One intake failing never
 * stops the other; its error is reported in that intake's result.
 * `config` is the RAW config (readRawConfig() or loadConfig() output; the
 * Circleback key is resolved here either way).
 */
export async function runEpisodeIntake(config: Pick<Config, "episodes" | "profile">, opts: EpisodeIntakeOptions = {}): Promise<EpisodeIntakeResult> {
  const wanted = new Set(opts.sources ?? ["circleback", "git"]);
  const result: EpisodeIntakeResult = {};
  const episodes = config.episodes;

  if (wanted.has("circleback")) {
    const circleback = episodes?.circleback;
    if (!circleback || circleback.enabled === false) result.circleback = { skipped: "episodes.circleback is not configured or is disabled" };
    else {
      try {
        const apiKey = resolveEnvString(circleback.apiKey, "episodes.circleback.apiKey");
        result.circleback = await syncCircleback({
          apiKey,
          db: opts.db,
          dataDir: opts.dataDir === undefined ? getDefaultDataDir() : opts.dataDir,
          fetchFn: opts.fetchFn,
          sleep: opts.sleep,
          full: opts.full,
          now: opts.now,
        });
      } catch (error) {
        result.circleback = { listed: 0, fetched: 0, inserted: 0, updated: 0, unchanged: 0, pending: 0, unavailable: 0, retries: 0, cursor: null, failedIds: [], errors: [message(error)] };
      }
    }
  }

  if (wanted.has("git")) {
    const git = episodes?.git;
    if (!git?.repos.length || !git.authors.length) result.git = { skipped: "episodes.git needs repos and authors" };
    else result.git = await syncGitEpisodes({ db: opts.db, repos: git.repos, authors: git.authors, days: git.days, gitLog: opts.gitLog, now: opts.now });
  }

  if (!opts.skipConsolidation && !sosiaOwnsCareerRecords({ db: opts.db })) result.consolidation = runConsolidation({ owner: consolidationOwner(config), db: opts.db, now: opts.now });
  return result;
}
