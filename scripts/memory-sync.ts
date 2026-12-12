// npm run memory:sync -- [--source people|content|career ...] [--dry-run] [--force] [--status]
// Copies what gigradar already holds (people, companies and interactions;
// enabled content items; owner-confirmed career nodes) to the memory
// service in its own config, once: a re-run sends only what is new or
// changed. With no service configured it sends nothing. `--status` prints
// where memory is written and recalled from.
import { parseArgs } from "node:util";

import { MEMORY_SYNC_SOURCES, syncMemory, type MemorySyncSource } from "../src/lib/memory/backfill.js";
import { memoryStatus } from "../src/lib/memory/index.js";

const { values } = parseArgs({
  options: {
    source: { type: "string", multiple: true },
    "dry-run": { type: "boolean" },
    force: { type: "boolean" },
    status: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const sources = (values.source ?? []) as MemorySyncSource[];
const bad = sources.find((s) => !MEMORY_SYNC_SOURCES.includes(s));

if (values.help || bad) {
  if (bad) console.error(`Unknown source: ${bad} (one of ${MEMORY_SYNC_SOURCES.join(", ")})`);
  console.log("Usage: npm run memory:sync -- [--source people|content|career ...] [--dry-run] [--force] [--status]");
  if (bad) process.exitCode = 1;
} else if (values.status) {
  console.log(JSON.stringify(await memoryStatus(), null, 2));
} else {
  const result = await syncMemory({ sources: sources.length ? sources : undefined, dryRun: values["dry-run"], force: values.force });
  console.log(JSON.stringify(result, null, 2));
  if (result.stopped) process.exitCode = 1;
}
