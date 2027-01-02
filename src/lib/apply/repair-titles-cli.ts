// `npm run apply:repair-titles -- [--apply]`
//
// One-off repair (#807): lists, and with --apply re-derives, the stored
// titles of applied-to gigs that carry a ledger note ("Head of Engineering
// (remote; pay unknown)"), keeping the note in the gig's raw payload. See
// repairLedgerNoteTitles(). A dry run by default. Reads no config and opens
// no network connection.
import { pathToFileURL } from "node:url";
import { repairLedgerNoteTitles } from "../store/applications.js";
import type { DbOption } from "../store/gigs.js";

const USAGE = "Usage: apply:repair-titles [--apply]";

export function runRepairTitles(argv: string[], print: (line: string) => void = (l) => console.log(l), opts: DbOption = {}) {
  for (const arg of argv) if (arg !== "--apply") throw new Error(`unknown argument "${arg}". ${USAGE}`);
  const result = repairLedgerNoteTitles({ dryRun: !argv.includes("--apply") }, opts);
  for (const r of result.repaired) {
    print(`  ${r.gigKey}: "${r.from}" -> "${r.to}"${r.noteKept ? "" : ` (raw payload is not an object: note "${r.note}" is not kept)`}`);
  }
  print(result.dryRun
    ? `${result.repaired.length} titles carry a ledger note; nothing changed (dry run, pass --apply).`
    : `${result.repaired.length} titles repaired.`);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    runRepairTitles(process.argv.slice(2));
  } catch (e) {
    console.error(`apply:repair-titles: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
