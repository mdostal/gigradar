// `npm run apply:import-log -- <file.tsv|-> [--channel <default>] [--dry-run]`
//
// Imports a legacy application log (a tab-separated file with a header
// row, as kept by hand or by an older tool) through importApplications(),
// so those applications take part in the one-application-per-job check
// (#367). Header names are matched case-insensitively, with aliases:
//
//   url | link | job_url | listing_url        the listing or application URL (required)
//   ats_url | apply_url | ats                  the employer ATS job URL
//   board_url | board | source_url             the board listing it came through
//   title | role | position | job_title        the job title (required)
//   company | employer | organization
//   channel | source | via | platform          how it was sent (default: --channel, else "manual")
//   date | submitted_at | applied_at | applied when it was sent
//   stage | status                             where it stands now (an application stage)
//
// All or nothing: one bad row rejects the file. Importing it again changes
// nothing. Reads no config and opens no network connection.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { isApplicationStage } from "../store/application-stages.js";
import { importApplications, type ImportedApplication, type ImportedApplicationResult } from "../store/applications.js";
import type { DbOption } from "../store/gigs.js";

const COLUMNS: Record<string, keyof ImportedApplication> = {};
const alias = (field: keyof ImportedApplication, ...names: string[]) => { for (const n of names) COLUMNS[n] = field; };
alias("url", "url", "link", "job_url", "listing_url");
alias("atsUrl", "ats_url", "apply_url", "ats");
alias("boardUrl", "board_url", "board", "source_url");
alias("title", "title", "role", "position", "job_title");
alias("company", "company", "employer", "organization");
alias("channel", "channel", "source", "via", "platform");
alias("submittedAt", "date", "submitted_at", "applied_at", "applied");
alias("stage", "stage", "status");

const header = (name: string) => name.trim().toLowerCase().replace(/[\s-]+/g, "_");

/** Parses a legacy TSV log into import rows. Throws on a missing url/title column or a bad row, naming the line. */
export function parseLegacyLog(text: string, defaultChannel = "manual"): ImportedApplication[] {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
  if (lines.length === 0) return [];
  const fields = lines[0]!.split("\t").map((h) => COLUMNS[header(h)]);
  if (!fields.includes("url")) throw new Error("the header has no url column (url, link, job_url, listing_url)");
  if (!fields.includes("title")) throw new Error("the header has no title column (title, role, position, job_title)");
  return lines.slice(1).map((line, index) => {
    const cells = line.split("\t");
    const row: Record<string, string> = {};
    fields.forEach((field, i) => {
      const cell = cells[i]?.trim();
      if (field && cell && row[field] === undefined) row[field] = cell;
    });
    const where = `line ${index + 2}`;
    if (!row.url) throw new Error(`${where}: no url`);
    if (!row.title) throw new Error(`${where}: no title`);
    let submittedAt: string | undefined;
    if (row.submittedAt) {
      const ms = Date.parse(row.submittedAt);
      if (Number.isNaN(ms)) throw new Error(`${where}: "${row.submittedAt}" is not a date`);
      submittedAt = new Date(ms).toISOString();
    }
    const stage = row.stage?.toLowerCase();
    if (stage && !isApplicationStage(stage)) throw new Error(`${where}: "${row.stage}" is not an application stage`);
    return {
      url: row.url,
      title: row.title,
      channel: row.channel ?? defaultChannel,
      ...(row.company ? { company: row.company } : {}),
      ...(row.atsUrl ? { atsUrl: row.atsUrl } : {}),
      ...(row.boardUrl ? { boardUrl: row.boardUrl } : {}),
      ...(submittedAt ? { submittedAt } : {}),
      ...(stage && isApplicationStage(stage) ? { stage } : {}),
    };
  });
}

export interface ImportLogArgs { file: string; channel?: string; dryRun: boolean }

const USAGE = "Usage: apply:import-log <file.tsv|-> [--channel <default>] [--dry-run]";

export function parseImportLogArgs(argv: string[]): ImportLogArgs {
  let file: string | undefined;
  let channel: string | undefined;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--channel") {
      channel = argv[++i];
      if (!channel || channel.startsWith("--")) throw new Error(`--channel needs a value. ${USAGE}`);
    } else if (arg.startsWith("--")) throw new Error(`unknown argument "${arg}". ${USAGE}`);
    else if (file === undefined) file = arg;
    else throw new Error(`give one file. ${USAGE}`);
  }
  if (!file) throw new Error(`give the log file. ${USAGE}`);
  return { file, ...(channel ? { channel } : {}), dryRun };
}

/** Runs the import. Returns the parsed rows and, unless a dry run, what was recorded. */
export function runImportLog(
  args: ImportLogArgs,
  io: { readFile(path: string): string; print(line: string): void } = { readFile: (p) => fs.readFileSync(p === "-" ? 0 : p, "utf8"), print: (l) => console.log(l) },
  opts: DbOption = {},
): { rows: ImportedApplication[]; results: ImportedApplicationResult[] } {
  const rows = parseLegacyLog(io.readFile(args.file), args.channel);
  if (args.dryRun) {
    io.print(`${rows.length} rows read; nothing imported (dry run).`);
    return { rows, results: [] };
  }
  const results = importApplications(rows, opts);
  const recorded = results.filter((r) => r.recorded).length;
  io.print(`${rows.length} rows: ${recorded} recorded, ${rows.length - recorded} already on record, ${results.filter((r) => r.gigCreated).length} new gigs.`);
  return { rows, results };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    runImportLog(parseImportLogArgs(process.argv.slice(2)));
  } catch (e) {
    console.error(`apply:import-log: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
