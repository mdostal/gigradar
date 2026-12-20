import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { importSourceSnapshot } from "../apply/runner.js";
import { resolveLlmCredential } from "../config/env-store.js";
import { loadConfig } from "../config/load.js";
import { applyInstallEnv } from "../store/install-env.js";
import { registerAllSources } from "./register-all.js";
import { getSource } from "./source.js";
import { workdaySourceFor } from "./workday-source.js";

async function main(): Promise<void> {
  // Same data directory, database and vault key as the dashboard and MCP
  // server on a supervised install, without exporting XDG variables (#534).
  applyInstallEnv();
  const { values } = parseArgs({
    options: {
      source: { type: "string" },
      html: { type: "string" },
      listings: { type: "string" },
      "print-extractor": { type: "boolean" },
    },
  });
  const { source, html, listings, "print-extractor": printExtractor } = values;
  if (!source || [html !== undefined, listings !== undefined, printExtractor === true].filter(Boolean).length !== 1) {
    throw new Error("Usage: npm run sources:import -- --source <id> (--html <file|-> | --listings <file|-> | --print-extractor)");
  }
  await registerAllSources();
  if (printExtractor) {
    const configured = loadConfig().sources.find((entry) => entry.id === source);
    const extractor = configured?.kind === "workday" ? workdaySourceFor(configured).pageExtractor : getSource(source)?.pageExtractor;
    if (!extractor) throw new Error(`Source "${source}" has no page extractor.`);
    console.log(`JSON.stringify(${extractor.script})`);
    return;
  }
  const read = (path: string) => readFileSync(path === "-" ? 0 : path, "utf8");
  const input = html !== undefined ? { html: read(html) } : { listings: JSON.parse(read(listings!)) as unknown };
  const result = await importSourceSnapshot(loadConfig(), source, input, {}, resolveLlmCredential());
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
