// The scheduler's once-a-day episodic intake (PANT-2180): Circleback and git
// commit summaries are read, then consolidated into the review queue.
// Nothing is promoted to memory here; the owner reviews the queue. A config
// with no `episodes` section never runs it.
import { runEpisodeIntake, type EpisodeIntakeOptions, type EpisodeIntakeResult } from "../lib/episodes/intake.js";
import { claimEpisodeIntakeDay } from "../lib/store/episodes.js";
import type { Config } from "../lib/types.js";

export interface DailyEpisodeIntakeOptions extends Omit<EpisodeIntakeOptions, "sources" | "full" | "skipConsolidation"> {
  config: Pick<Config, "episodes" | "profile">;
  timezone: string;
  runFn?: typeof runEpisodeIntake;
}

/**
 * Runs the intake once per local day; a second call the same day, or a
 * config with nothing to read, does nothing and returns undefined.
 */
export async function runDailyEpisodeIntake(options: DailyEpisodeIntakeOptions): Promise<(EpisodeIntakeResult & { day: string }) | undefined> {
  const { config, timezone, runFn, ...intake } = options;
  const episodes = config.episodes;
  const circleback = !!episodes?.circleback && episodes.circleback.enabled !== false;
  const git = !!episodes?.git?.repos.length && !!episodes.git.authors.length;
  if (!circleback && !git) return undefined;
  const now = new Date(intake.now ?? Date.now());
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short" }).format(now);
  if (!claimEpisodeIntakeDay(day, { db: intake.db, now: now.toISOString() })) return undefined;
  return { day, ...(await (runFn ?? runEpisodeIntake)(config, { ...intake, now: now.toISOString() })) };
}
