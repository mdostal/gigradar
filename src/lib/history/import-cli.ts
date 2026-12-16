// `npm run history:import -- [--linkedin-csv <path>] [--gmail-since YYYY-MM-DD]
//   [--mailbox <sourceId>]... [--cohort <file.json>] [--receipts-only] [--dry-run] [--json]`
//
// Imports the owner's application history (#442): a LinkedIn data export's
// `Jobs/Job Applications.csv`, the receipts and rejections in the enabled
// Gmail mailboxes since a date, and estimated cohorts from a JSON file (a
// cohort or a list: cohortKey, label, platform, startDate, endDate,
// verifiedRelayedCount, estimatedMin, estimatedMax, evidenceNotes).
// With --receipts-only, mail adds an application only from a receipt.
// Re-running it adds nothing; it fills only fields still empty. Prints the
// diff report (added, enriched, deduped, skippedNoise, unresolved).
// Resolves the config only with --gmail-since, and prints nothing from it.
import { pathToFileURL } from "node:url";
import type { DbOption } from "../store/gigs.js";
import { runApplicationHistoryImport, type HistoryImportArgs, type HistoryImportRun, type HistoryRunDeps } from "./run.js";

const USAGE = "Usage: history:import [--linkedin-csv <path>] [--gmail-since YYYY-MM-DD] [--mailbox <sourceId>]... [--cohort <file.json>] [--receipts-only] [--dry-run] [--json]";

export interface HistoryCliArgs extends HistoryImportArgs { json: boolean }

export function parseHistoryImportArgs(argv: string[]): HistoryCliArgs {
  const args: HistoryCliArgs = { json: false };
  const value = (flag: string, next: string | undefined) => {
    if (!next || next.startsWith("--")) throw new Error(`${flag} needs a value. ${USAGE}`);
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--receipts-only") args.receiptsOnly = true;
    else if (arg === "--linkedin-csv") args.linkedinCsvPath = value(arg, argv[++i]);
    else if (arg === "--gmail-since") args.gmailSince = value(arg, argv[++i]);
    else if (arg === "--mailbox") (args.mailboxes ??= []).push(value(arg, argv[++i]));
    else if (arg === "--cohort") args.cohortPath = value(arg, argv[++i]);
    else throw new Error(`unknown argument "${arg}". ${USAGE}`);
  }
  if (!args.linkedinCsvPath && !args.gmailSince && !args.cohortPath) throw new Error(`nothing to import. ${USAGE}`);
  if (args.mailboxes && !args.gmailSince) throw new Error(`--mailbox needs --gmail-since. ${USAGE}`);
  return args;
}

/** The report as lines for a terminal. */
export function formatHistoryImport(run: HistoryImportRun): string[] {
  const r = run.report;
  const lines = [
    `${r.dryRun ? "Dry run (nothing written): " : ""}${r.added} added, ${r.enriched} enriched (${r.dated} dated), ${r.deduped} deduped, ` +
      `${r.skippedNoise} noise skipped, ${r.unresolved} unresolved, ${r.cohortsUpserted} cohorts upserted.`,
  ];
  for (const month of Object.keys(r.addedByMonth).sort()) {
    const channels = Object.entries(r.addedByMonth[month]!).sort(([a], [b]) => a.localeCompare(b));
    lines.push(`added ${month}: ${channels.map(([channel, n]) => `${channel} ${n}`).join(", ")}`);
  }
  for (const box of run.mailboxesRead) lines.push(`mailbox ${box.sourceId} (${box.mailbox}): ${box.messages} messages read`);
  for (const box of run.mailboxErrors) lines.push(`mailbox ${box.sourceId}: not read: ${box.error}`);
  for (const [platform, count] of Object.entries(r.relayed)) lines.push(`${platform}: ${count} relayed replies seen`);
  for (const d of r.details.filter((d) => d.result === "added" || d.result === "enriched" || d.result === "unresolved")) {
    lines.push(`  ${d.result.padEnd(10)} ${d.ref}${d.gigKey ? ` -> ${d.gigKey}` : ""}${d.fields ? ` (${d.fields.join(", ")})` : ""}${d.reason ? `: ${d.reason}` : ""}`);
  }
  return lines;
}

export async function runHistoryImportCli(
  argv: string[],
  io: { print(line: string): void } = { print: (l) => console.log(l) },
  deps: HistoryRunDeps = {},
  opts: DbOption = {},
): Promise<HistoryImportRun> {
  const { json, ...args } = parseHistoryImportArgs(argv);
  const run = await runApplicationHistoryImport(args, deps, opts);
  if (json) io.print(JSON.stringify(run, null, 2));
  else for (const line of formatHistoryImport(run)) io.print(line);
  return run;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runHistoryImportCli(process.argv.slice(2)).catch((e: unknown) => {
    console.error(`history:import: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
