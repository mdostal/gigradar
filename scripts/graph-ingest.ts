// npm run graph:ingest -- [--repo path ...] [--no-tree] [--no-answers]
// Builds the Career Knowledge Graph (PANT-2011) from the imported career
// tree, local git repos and the owner's confirmed answers. Re-running only adds.
import { parseArgs } from "node:util";
import { ingestCareerGraph } from "../src/lib/career-graph/ingest.js";
import { careerGraphStats } from "../src/lib/store/career-graph.js";

const { values } = parseArgs({
  options: {
    repo: { type: "string", multiple: true },
    "no-tree": { type: "boolean" },
    "no-answers": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log("Usage: npm run graph:ingest -- [--repo path ...] [--no-tree] [--no-answers]");
} else {
  const report = await ingestCareerGraph({ repos: values.repo ?? [], tree: !values["no-tree"], answers: !values["no-answers"] });
  if (!report.sources.tree && !values["no-tree"]) console.error("No career tree imported yet (npm run profile:ingest); skipped it.");
  for (const failure of report.failures) console.error(`failed: ${failure.source}: ${failure.reason}`);
  console.log(JSON.stringify({ ...report, graph: careerGraphStats() }, null, 2));
  if (report.failures.length) process.exitCode = 1;
}
