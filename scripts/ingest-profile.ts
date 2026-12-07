import { parseArgs } from "node:util";
import { ingestProfileCorpus } from "../src/lib/profile-ingestion/corpus.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { site: { type: "string", multiple: true }, linkedin: { type: "string", multiple: true } },
});

if (!positionals.length && !values.site?.length && !values.linkedin?.length) {
  console.error("Usage: npm run profile:ingest -- [files or folders...] [--site public-url] [--linkedin export-folder]");
  process.exitCode = 1;
} else {
  const { tree, failures, cacheHits } = await ingestProfileCorpus(positionals, values.site ?? [], values.linkedin ?? []);
  // Say why each document failed: a provider usage cap or bad credential reads very differently from a corrupt file.
  for (const failure of failures) console.error(`failed (${failure.stage}): ${failure.source}: ${failure.reason}`);
  const reasons = [...new Set(failures.filter((failure) => failure.stage === "extract").map((failure) => failure.reason))];
  if (reasons.length === 1 && failures.length > 1) console.error(`All ${failures.length} extraction failures share one cause: ${reasons[0]}`);
  console.log(JSON.stringify({ people: tree.people.length, employers: tree.employers.length, cacheHits, failures: failures.length, failureReasons: reasons }));
  if (failures.length) process.exitCode = 1;
}
