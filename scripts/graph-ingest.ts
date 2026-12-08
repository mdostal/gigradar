// npm run graph:ingest -- [--corpus dir ...] [--repos-root dir ...] [--repo path ...] [options]
// Builds the Career Knowledge Graph (PANT-2011, PANT-2018) from every
// source the owner points it at: corpus folders (resumes, notes, writings,
// LinkedIn exports, ground-truth-rules/, MANIFEST.json), public sites and
// feeds, every git repo under a root, the imported career tree and the
// owner's confirmed answers. Then refreshes the knowledge gap map.
// Paths come from these flags only; nothing about the owner lives in code.
// Re-running is incremental: unchanged documents are cache hits.
import { parseArgs } from "node:util";
import { ingestCareerGraph } from "../src/lib/career-graph/ingest.js";
import { careerGraphStats } from "../src/lib/store/career-graph.js";

const USAGE = `Usage: npm run graph:ingest -- [options]
  --corpus <dir|file>      corpus folder or file (repeatable): .md .txt .pdf .docx .html .json .yaml, LinkedIn CSVs,
                           ground-truth-rules/ owner overrides, MANIFEST.json of public URLs
  --site <url>             public site to crawl (repeatable)
  --feed <url>             RSS/Atom feed whose articles join the corpus (repeatable)
  --linkedin <dir>         LinkedIn export folder (repeatable)
  --repos-root <dir>       folder searched for git repos, each imported (repeatable)
  --repo <path>            one git repo (repeatable)
  --author-email <email>   your git author email, to count your own commits (repeatable)
  --no-tree                skip the imported career tree
  --no-answers             skip confirmed answers`;

const { values } = parseArgs({
  options: {
    corpus: { type: "string", multiple: true },
    site: { type: "string", multiple: true },
    feed: { type: "string", multiple: true },
    linkedin: { type: "string", multiple: true },
    "repos-root": { type: "string", multiple: true },
    repo: { type: "string", multiple: true },
    "author-email": { type: "string", multiple: true },
    "no-tree": { type: "boolean" },
    "no-answers": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log(USAGE);
} else {
  const report = await ingestCareerGraph({
    corpus: values.corpus ?? [],
    sites: values.site ?? [],
    feeds: values.feed ?? [],
    linkedin: values.linkedin ?? [],
    repos: values.repo ?? [],
    reposRoots: values["repos-root"] ?? [],
    authorEmails: values["author-email"] ?? [],
    tree: !values["no-tree"],
    answers: !values["no-answers"],
  });
  if (!report.sources.tree && !values["no-tree"]) console.error("No career tree imported yet (pass --corpus, or npm run profile:ingest); skipped it.");
  for (const failure of report.failures) console.error(`failed: ${failure.source}: ${failure.reason}`);
  const reasons = [...new Set(report.failures.map((failure) => failure.reason.replace(/^extract: /, "")))];
  if (reasons.length === 1 && report.failures.length > 1) console.error(`All ${report.failures.length} failures share one cause: ${reasons[0]}`);
  for (const problem of report.sources.corpus?.rules.problems ?? []) console.error(`ground-truth rule skipped: ${problem}`);
  console.log(JSON.stringify({ ...report, graph: careerGraphStats() }, null, 2));
  if (report.failures.length) process.exitCode = 1;
}
