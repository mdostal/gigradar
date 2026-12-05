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
  console.log(JSON.stringify({ people: tree.people.length, employers: tree.employers.length, cacheHits, failures: failures.length }));
  if (failures.length) process.exitCode = 1;
}
