// `npm run outcomes:rebuild -- [--from <YYYY-MM-DD>]`
//
// Recomputes the weekly outcome snapshots (PANT-2769) from the store and
// replaces the stored weeks: every week, or the weeks from the one holding
// --from. Safe to run any number of times; the same store gives the same
// rows. Prints one line per week written (counts only).
import { pathToFileURL } from "node:url";
import { rebuildOutcomeWeeks } from "./outcome-trend.js";

const USAGE = "Usage: outcomes:rebuild [--from <YYYY-MM-DD>]";

export function parseOutcomeRebuildArgs(argv: string[]): { from?: string } {
  if (argv.length === 0) return {};
  if (argv.length === 2 && argv[0] === "--from" && /^\d{4}-\d{2}-\d{2}$/.test(argv[1]!) && !Number.isNaN(Date.parse(argv[1]!))) return { from: argv[1]! };
  throw new Error(USAGE);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const weeks = rebuildOutcomeWeeks(parseOutcomeRebuildArgs(process.argv.slice(2)));
    for (const w of weeks) {
      console.log(`${w.week} (${w.weekStart}): sent ${w.sent}, replied ${w.replied}, screen ${w.screen}, interview ${w.interview}, assessment ${w.assessment}, proposed ${w.proposed}, offer ${w.offer}, rejected ${w.rejected}, expired ${w.expired}, pulled ${w.pulled}`);
    }
    console.log(`outcomes:rebuild: ${weeks.length} week(s) written`);
  } catch (e) {
    console.error(`outcomes:rebuild: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
