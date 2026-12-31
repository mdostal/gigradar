// The scheduler's once-a-day episodic intake (PANT-2180): Circleback and git
// commit summaries are read, then consolidated into the review queue.
// Nothing is promoted to memory here; the owner reviews the queue. A config
// with no `episodes` section never runs it. Once Sosia owns the career
// records, intake continues without consolidation into the career tables.
import { runEpisodeIntake, type EpisodeIntakeOptions, type EpisodeIntakeResult } from "../lib/episodes/intake.js";
import { claimEpisodeIntakeDay, episodeIntakeDayClaimed } from "../lib/store/episodes.js";
import { checkSosiaSwitch, readSosiaSwitch } from "../lib/sosia/switch.js";
import type { Config } from "../lib/types.js";

export interface DailyEpisodeIntakeOptions extends Omit<EpisodeIntakeOptions, "sources" | "full" | "skipConsolidation"> {
  config: Pick<Config, "episodes" | "profile" | "sosia">;
  timezone: string;
  runFn?: typeof runEpisodeIntake;
  /** Overrides asking `<command> switch state` (tests). */
  askSosia?: () => Promise<unknown>;
}

/**
 * Runs the intake once per local day; a second call the same day, or a
 * config with nothing to read, does nothing and returns undefined.
 */
export async function runDailyEpisodeIntake(options: DailyEpisodeIntakeOptions): Promise<(EpisodeIntakeResult & { day: string }) | undefined> {
  const { config, timezone, runFn, askSosia, ...intake } = options;
  const episodes = config.episodes;
  const circleback = !!episodes?.circleback && episodes.circleback.enabled !== false;
  const git = !!episodes?.git?.repos.length && !!episodes.git.authors.length;
  if (!circleback && !git) return undefined;
  const now = new Date(intake.now ?? Date.now());
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short" }).format(now);
  // The scheduler comes by every few minutes: Sosia is asked once a day, not each time.
  if (episodeIntakeDayClaimed(day, { db: intake.db })) return undefined;
  // Check before claiming the day so a failed cleanup leaves intake eligible to retry.
  // A switch GigRadar already saw holds when Sosia cannot be asked.
  const state = config.sosia?.enabled
    ? (await checkSosiaSwitch(config.sosia, { db: intake.db, now, ask: askSosia })).state
    : readSosiaSwitch({ db: intake.db });
  if (!claimEpisodeIntakeDay(day, { db: intake.db, now: now.toISOString() })) return undefined;
  return { day, ...(await (runFn ?? runEpisodeIntake)(config, { ...intake, now: now.toISOString(), skipConsolidation: state?.mode === "own" })) };
}
