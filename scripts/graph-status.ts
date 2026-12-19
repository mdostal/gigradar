// npm run graph:status -- [--gaps] [--kind project ...] [--level unknown ...] [--topic Kafka ...] [--limit 50]
// What the career graph has read (the corpus source registry) and how well
// it knows each node (the gap and confidence map). Read-only.
import { parseArgs } from "node:util";
import { computeKnowledgeGaps, KNOWLEDGE_LEVELS, type KnowledgeLevel } from "../src/lib/career-graph/gaps.js";
import { CAREER_NODE_KINDS, careerGraphStats, type CareerNodeKind } from "../src/lib/store/career-graph.js";
import { corpusSourceSummary } from "../src/lib/store/corpus-sources.js";

const { values } = parseArgs({
  options: {
    gaps: { type: "boolean" },
    kind: { type: "string", multiple: true },
    level: { type: "string", multiple: true },
    topic: { type: "string", multiple: true },
    limit: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const kinds = (values.kind ?? []) as CareerNodeKind[];
const levels = (values.level ?? []) as KnowledgeLevel[];
const badKind = kinds.find((kind) => !CAREER_NODE_KINDS.includes(kind));
const badLevel = levels.find((level) => !KNOWLEDGE_LEVELS.includes(level));

if (values.help || badKind || badLevel) {
  if (badKind) console.error(`Unknown kind: ${badKind} (one of ${CAREER_NODE_KINDS.join(", ")})`);
  if (badLevel) console.error(`Unknown level: ${badLevel} (one of ${KNOWLEDGE_LEVELS.join(", ")})`);
  console.log("Usage: npm run graph:status -- [--gaps] [--kind <kind> ...] [--level <level> ...] [--topic <requirement> ...] [--limit n]");
  if (badKind || badLevel) process.exitCode = 1;
} else {
  const gaps = computeKnowledgeGaps({ kinds, levels, topics: values.topic ?? [], limit: values.limit ? Number(values.limit) : 50 });
  const output: Record<string, unknown> = { corpus: corpusSourceSummary(), graph: careerGraphStats(), gaps: gaps.summary };
  if (values.gaps || kinds.length || levels.length) output.nodes = gaps.nodes;
  if (gaps.topics.length) output.topics = gaps.topics;
  console.log(JSON.stringify(output, null, 2));
}
