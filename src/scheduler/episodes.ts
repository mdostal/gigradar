// The scheduler's once-a-day episodic intake (PANT-2180): Circleback and git
// commit summaries are read, then consolidated into the review queue.
// Nothing is promoted to memory here; the owner reviews the queue. A config
// with no `episodes` section never runs it. Once Sosia owns the career
// records (so-25) the episode tables are read-only, so the day is skipped
// with a note instead of failing on every recording.
import { runEpisodeIntake, type EpisodeIntakeOptions, type EpisodeIntakeResult } from "../lib/episodes/intake.js";
import { claimEpisodeIntakeDay } from "../lib/store/episodes.js";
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
  if (!claimEpisodeIntakeDay(day, { db: intake.db, now: now.toISOString() })) return undefined;
  // Sosia is asked once a day, here; a switch GigRadar already saw holds when it cannot be.
  const state = config.sosia?.enabled
    ? (await checkSosiaSwitch(config.sosia, { db: intake.db, now, ask: askSosia })).state
    : readSosiaSwitch({ db: intake.db });
  if (state?.mode === "own") {
    const skipped = `Sosia owns the career records since ${state.switchedAt ?? "the switch"}; GigRadar's episode tables are read-only, so recordings are taken in Sosia`;
    return { day, circleback: { skipped }, git: { skipped } };
  }
  return { day, ...(await (runFn ?? runEpisodeIntake)(config, { ...intake, now: now.toISOString() })) };
}
