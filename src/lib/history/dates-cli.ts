// `npm run history:dates -- [--min-cluster N] [--unmark <timestamp>]... [--dry-run] [--json]`
//
// Without --unmark: lists the dated applications that share one exact sent
// timestamp (import stamps, PANT-2770), the ones already date unknown, and
// the dated ones by month. With --unmark: marks every dated application at
// exactly those timestamps as date unknown, so a receipt from
// `history:import` can restore the real date. Uses only the store, no mail.
import { pathToFileURL } from "node:url";
import type { DbOption } from "../store/gigs.js";
import { auditApplicationDates, markApplicationDatesUnknown, type DateAudit, type MarkDatesResult } from "./date-audit.js";

const USAGE = "Usage: history:dates [--min-cluster N] [--unmark <timestamp>]... [--dry-run] [--json]";

export interface HistoryDatesArgs { minCluster?: number; unmark: string[]; dryRun: boolean; json: boolean }

export function parseHistoryDatesArgs(argv: string[]): HistoryDatesArgs {
  const args: HistoryDatesArgs = { unmark: [], dryRun: false, json: false };
  const value = (flag: string, next: string | undefined) => {
    if (!next || next.startsWith("--")) throw new Error(`${flag} needs a value. ${USAGE}`);
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--unmark") args.unmark.push(value(arg, argv[++i]));
    else if (arg === "--min-cluster") {
      const n = Number(value(arg, argv[++i]));
      if (!Number.isInteger(n) || n < 2) throw new Error(`--min-cluster must be a whole number of at least 2. ${USAGE}`);
      args.minCluster = n;
    } else throw new Error(`unknown argument "${arg}". ${USAGE}`);
  }
  if (args.dryRun && args.unmark.length === 0) throw new Error(`--dry-run goes with --unmark. ${USAGE}`);
  return args;
}

const counts = (record: Record<string, number>) =>
  Object.entries(record).sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(", ");

export function formatDateAudit(audit: DateAudit): string[] {
  return [
    `${audit.total} applications, ${audit.dateUnknown} with the date unknown.`,
    `dated by month: ${counts(audit.datedByMonth)}`,
    ...(audit.clusters.length ? ["shared timestamps (possible import stamps):"] : []),
    ...audit.clusters.map((c) => `  ${c.submittedAt}  ${c.count}  [${counts(c.channels)}]  learned from ${counts(c.learnedFrom)}`),
  ];
}

export function formatMarkDates(result: MarkDatesResult): string[] {
  return [
    `${result.dryRun ? "Dry run (nothing written): " : ""}${result.marked} applications marked date unknown.`,
    ...Object.keys(result.byMonth).sort().map((month) => `  ${month}: ${counts(result.byMonth[month]!)}`),
    ...result.notFound.map((stamp) => `  no dated application at ${stamp}`),
  ];
}

export function runHistoryDatesCli(
  argv: string[],
  io: { print(line: string): void } = { print: (l) => console.log(l) },
  opts: DbOption = {},
): DateAudit | MarkDatesResult {
  const args = parseHistoryDatesArgs(argv);
  const result = args.unmark.length
    ? markApplicationDatesUnknown(args.unmark, { ...opts, dryRun: args.dryRun })
    : auditApplicationDates({ ...opts, minCluster: args.minCluster });
  if (args.json) io.print(JSON.stringify(result, null, 2));
  else for (const line of "clusters" in result ? formatDateAudit(result) : formatMarkDates(result)) io.print(line);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    runHistoryDatesCli(process.argv.slice(2));
  } catch (e) {
    console.error(`history:dates: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
