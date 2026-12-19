import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../config/load.js";
import { readRawConfig } from "../config/save.js";
import { MATCH_BOARDS, runBoardSetupCheck } from "./match-board-check.js";
import { formatBoardSetupReport } from "./match-board-setup.js";

/**
 * `npm run sources:board-check -- --source <talenthop|jobgether> [--preferences <file>] [--matches <file>] [--scores-only] [--json]`
 *
 * The setup check for an aggregator board with its own matching
 * (PANT-1961). Without --preferences it reads the board's preferences page
 * through the source's browser session (settings.cdpUrl or
 * settings.sessionStatePath). Exits 2 when there are settings to change.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      source: { type: "string" },
      preferences: { type: "string" },
      matches: { type: "string" },
      "scores-only": { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const ids = MATCH_BOARDS.map((board) => board.spec.id);
  const sources = values.source ? [values.source] : [];
  if (sources.length === 0) {
    throw new Error(`Usage: npm run sources:board-check -- --source <${ids.join("|")}> [--preferences <file>] [--matches <file>] [--scores-only] [--json]`);
  }
  const read = (path: string) => readFileSync(path === "-" ? 0 : path, "utf8");
  const live = values.preferences === undefined && !values["scores-only"];
  // Only a live read needs the session settings resolved; nothing from the config is printed.
  const config = live ? loadConfig() : readRawConfig() as unknown as Parameters<typeof runBoardSetupCheck>[0];
  let failing = false;
  for (const sourceId of sources) {
    const report = await runBoardSetupCheck(config, sourceId, {
      ...(values.preferences !== undefined && { preferencesHtml: read(values.preferences) }),
      ...(values.matches !== undefined && { matchesHtml: read(values.matches) }),
      skipPreferences: values["scores-only"] === true,
    });
    console.log(values.json ? JSON.stringify(report, null, 2) : formatBoardSetupReport(report));
    if (!report.ok) failing = true;
  }
  if (failing) process.exitCode = 2;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
