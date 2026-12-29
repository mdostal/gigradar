// `npm run trackers:import -- --tracker <id> (--rows <file> | --html <file>) [--taken-at <ISO>] [--page-list <name>] [--reported-rows <count>]`
// `npm run trackers:import -- --tracker <id> --print-extractor`
// `npm run trackers:import -- --list`
//
// The command-line way into importTrackerRows() (#302): rows that a
// signed-in browser read from a board's applications page, or a saved copy
// of that page, run through the shared reconciler. `--rows -` and
// `--html -` read standard input. `--print-extractor` prints the script to
// evaluate in the page (it returns the rows; wrap it in JSON.stringify()
// to copy them out).
//
// Reads no config and opens no network connection. Prints counts, gig
// keys and titles from the owner's own store; nothing here is a secret.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { ownerTimeZone } from "../config/owner-zone.js";
import { importTrackerRows, importTrackerThreads } from "./import.js";
import type { TrackerSyncResult } from "./reconcile.js";
import { registerAllTrackers } from "./register-all.js";
import { getTracker, listTrackers } from "./tracker.js";

export type TrackerImportArgs =
  | { mode: "list" }
  | { mode: "print-extractor"; tracker: string; threads?: true }
  | { mode: "import"; tracker: string; rows?: string; html?: string; takenAt?: string; pageList?: string; reportedRows?: number; threads?: true };

const USAGE = "Usage: trackers:import --tracker <id> [--threads] (--rows <file|-> | --html <file|->) [--taken-at <ISO>] [--page-list <name>] [--reported-rows <count>] | --tracker <id> [--threads] --print-extractor | --list";

export function parseTrackerImportArgs(argv: string[]): TrackerImportArgs {
  let tracker = "";
  let rows: string | undefined;
  let html: string | undefined;
  let takenAt: string | undefined;
  let pageList: string | undefined;
  let reportedRows: number | undefined;
  let printExtractor = false;
  let list = false;
  let threads = false;
  const value = (flag: string, i: number): string => {
    const v = argv[i];
    if (v === undefined || (v.startsWith("--") && v.length > 2)) throw new Error(`${flag} needs a value. ${USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list") list = true;
    else if (arg === "--threads") threads = true;
    else if (arg === "--print-extractor") printExtractor = true;
    else if (arg === "--tracker") tracker = value(arg, ++i).trim();
    else if (arg === "--rows") rows = value(arg, ++i);
    else if (arg === "--html") html = value(arg, ++i);
    else if (arg === "--taken-at") takenAt = value(arg, ++i);
    else if (arg === "--reported-rows") reportedRows = Number(value(arg, ++i));
    else if (arg === "--page-list") pageList = value(arg, ++i);
    else throw new Error(`unknown argument "${arg}". ${USAGE}`);
  }
  if (list) return { mode: "list" };
  if (!tracker) throw new Error(`--tracker is required. ${USAGE}`);
  if (threads && pageList !== undefined) throw new Error("--page-list applies to application pages only.");
  if (threads && reportedRows !== undefined) throw new Error("--reported-rows applies to application pages only.");
  const threadMode = threads ? { threads: true as const } : {};
  if (printExtractor) return { mode: "print-extractor", tracker, ...threadMode };
  if ((rows === undefined) === (html === undefined)) throw new Error(`give one of --rows or --html. ${USAGE}`);
  return { mode: "import", tracker, ...threadMode, ...(rows !== undefined ? { rows } : {}), ...(html !== undefined ? { html } : {}), ...(takenAt !== undefined ? { takenAt } : {}), ...(pageList !== undefined ? { pageList } : {}), ...(reportedRows !== undefined ? { reportedRows } : {}) };
}

export interface TrackerImportIo {
  readFile(path: string): string;
  print(line: string): void;
}

const defaultIo: TrackerImportIo = {
  // "-" is standard input (file descriptor 0).
  readFile: (path) => fs.readFileSync(path === "-" ? 0 : path, "utf8"),
  print: (line) => console.log(line),
};

function printResult(result: TrackerSyncResult, io: TrackerImportIo): void {
  if (result.outcome === "partial") {
    io.print(`${result.trackerId}: partial, read ${result.rows} of ${result.reportedRows} reported rows.`);
    return;
  }
  if (result.outcome === "parse-failed") {
    io.print(`${result.trackerId}: parse failed. ${result.pageUrl} shows ${result.jobRows} job rows and none could be read; nothing was imported.`);
    return;
  }
  io.print(`${result.trackerId}: ${result.rows} rows. Moved ${result.moved.length}, found ${result.found.length}, current ${result.current.length}, unmatched ${result.unmatched.length}, labels not understood ${result.unknownLabels.length}.`);
  for (const m of result.moved) io.print(`  moved   ${m.gigKey}: ${m.from} -> ${m.to} (${m.label})`);
  for (const f of result.found) io.print(`  found   ${f.gigKey}: ${f.stage}${f.gigCreated ? " (new gig)" : ""}`);
  for (const u of result.unfinished) io.print(`  unfinished: ${u.title || "(no title)"}${u.gigKey ? ` (${u.gigKey})` : ""}`);
  for (const u of result.unmatched) io.print(`  unmatched (${u.reason}): ${u.title || "(no title)"}${u.candidateGigKeys ? ` (${u.candidateGigKeys.join(", ")})` : ""}`);
  for (const l of result.unknownLabels) io.print(`  label not understood: "${l.label}"`);
}

/** Runs the command. Returns the import's result, or undefined for the two modes that only print. */
export function runTrackerImport(args: TrackerImportArgs, io: TrackerImportIo = defaultIo): TrackerSyncResult | ReturnType<typeof importTrackerThreads> | undefined {
  registerAllTrackers();
  if (args.mode === "list") {
    for (const t of listTrackers()) io.print(`${t.id}\t${t.label}\t${(t.pageUrls ?? [t.listUrl]).join(" ")}`);
    return undefined;
  }
  if (args.mode === "print-extractor") {
    const tracker = getTracker(args.tracker);
    if (!tracker) throw new Error(`no status tracker "${args.tracker}". Registered: ${listTrackers().map((t) => t.id).join(", ") || "none"}.`);
    const script = args.threads ? tracker.threads?.extractorScript : tracker.extractorScript;
    if (!script) throw new Error(`status tracker "${args.tracker}" ships no page-side extractor`);
    io.print(script);
    return undefined;
  }
  let rows: unknown;
  let html: string | undefined;
  if (args.rows !== undefined) {
    try {
      rows = JSON.parse(io.readFile(args.rows));
    } catch (e) {
      throw new Error(`--rows is not readable JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    html = io.readFile(args.html ?? "-");
  }
  const input = { rows, html, takenAt: args.takenAt };
  if (args.threads) {
    const result = importTrackerThreads(args.tracker, input);
    io.print(`${result.trackerId}: ${result.threadsSynced} message threads synced.`);
    return result;
  }
  const result = importTrackerRows(args.tracker, { ...input, list: args.pageList, reportedRows: args.reportedRows }, { timeZone: ownerTimeZone() });
  printResult(result, io);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    runTrackerImport(parseTrackerImportArgs(process.argv.slice(2)));
  } catch (e) {
    console.error(`trackers:import: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
