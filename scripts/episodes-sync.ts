// npm run episodes:sync -- [--source circleback|git ...] [--full] [--no-consolidate]
// Pulls new episodes (Circleback meetings, weekly git commit summaries) into
// gigradar and stages what they say in the review queue (/profile/review);
// nothing is promoted until approved. Incremental and idempotent: a re-run
// adds nothing already held. `--full` re-reads every Circleback meeting,
// ignoring the cursor. The Circleback key is read from the env var config
// names; it is never printed.
import { parseArgs } from "node:util";

import { loadConfig } from "../src/lib/config/load.js";
import { runEpisodeIntake } from "../src/lib/episodes/intake.js";

const SOURCES = ["circleback", "git"] as const;
type Source = (typeof SOURCES)[number];

const { values } = parseArgs({
  options: {
    source: { type: "string", multiple: true },
    full: { type: "boolean" },
    "no-consolidate": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const sources = (values.source ?? []) as Source[];
const bad = sources.find((s) => !SOURCES.includes(s));

if (values.help || bad) {
  if (bad) console.error(`Unknown source: ${bad} (one of ${SOURCES.join(", ")})`);
  console.log("Usage: npm run episodes:sync -- [--source circleback|git ...] [--full] [--no-consolidate]");
  if (bad) process.exitCode = 1;
} else {
  const result = await runEpisodeIntake(loadConfig(), {
    sources: sources.length ? sources : undefined,
    full: values.full,
    skipConsolidation: values["no-consolidate"],
  });
  console.log(JSON.stringify(result, null, 2));
  const errors = [result.circleback, result.git].flatMap((r) => (r && "errors" in r ? r.errors : []));
  if (errors.length) process.exitCode = 1;
}
