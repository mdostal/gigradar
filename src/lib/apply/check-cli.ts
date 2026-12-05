// `npm run apply:check -- <url> [--company <name>] [--title <title>] [--gig <key>] [--window-days <n>] [--json]`
//
// The command-line way into checkPriorApplication() (#367): "have I
// applied to this job already?" for a job URL from any channel (a LinkedIn
// post or repost, a board listing or out-link, the employer's ATS page).
// Exit 0: no earlier application. Exit 2: one or more earlier applications
// (listed). Exit 1: a usage or input error.
//
// Reads no config and opens no network connection. Prints titles, gig keys
// and URLs from the owner's own store; nothing here is a secret.
import { pathToFileURL } from "node:url";
import { checkPriorApplication, describePriorApplication, type ApplicationCheck, type ApplicationCheckInput } from "./application-check.js";
import type { ApplicationCheckOptions } from "./application-check.js";

/** The exit code for "an earlier application to this job is on record". */
export const ALREADY_APPLIED_EXIT = 2;

export interface ApplyCheckArgs extends ApplicationCheckInput {
  json: boolean;
  windowDays?: number;
}

const USAGE = "Usage: apply:check <url> [--company <name>] [--title <title>] [--gig <key>] [--window-days <n>] [--json]";

export function parseApplyCheckArgs(argv: string[]): ApplyCheckArgs {
  const args: ApplyCheckArgs = { json: false };
  const value = (flag: string, i: number): string => {
    const v = argv[i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value. ${USAGE}`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") args.json = true;
    else if (arg === "--company") args.company = value(arg, ++i);
    else if (arg === "--title") args.title = value(arg, ++i);
    else if (arg === "--gig") args.gigKey = value(arg, ++i);
    else if (arg === "--window-days") {
      const n = Number(value(arg, ++i));
      if (!Number.isInteger(n) || n < 0) throw new Error(`--window-days must be a whole number of days. ${USAGE}`);
      args.windowDays = n;
    } else if (arg.startsWith("--")) throw new Error(`unknown argument "${arg}". ${USAGE}`);
    else if (args.url === undefined) args.url = arg;
    else throw new Error(`give one URL. ${USAGE}`);
  }
  if (!args.url && !args.gigKey && !(args.company && args.title)) throw new Error(`give a job URL, --gig, or --company and --title. ${USAGE}`);
  return args;
}

/** Runs the check, prints it, and returns it with the exit code to use. */
export function runApplyCheck(args: ApplyCheckArgs, print: (line: string) => void = console.log, opts: ApplicationCheckOptions = {}): { check: ApplicationCheck; exitCode: number } {
  const check = checkPriorApplication(args, { ...opts, ...(args.windowDays !== undefined ? { windowDays: args.windowDays } : {}) });
  const exitCode = check.alreadyApplied ? ALREADY_APPLIED_EXIT : 0;
  if (args.json) {
    print(JSON.stringify(check, null, 2));
    return { check, exitCode };
  }
  if (check.resolved) {
    const ats = check.resolved.ats ? `${check.resolved.ats.identity} (${check.resolved.ats.url})` : "not known from the URL";
    print(`channel: ${check.resolved.channel}; ATS job: ${ats}`);
  }
  if (check.gigKey) print(`gig: ${check.gigKey}${check.title ? ` (${check.title}${check.company ? ` at ${check.company}` : ""})` : ""}`);
  if (!check.alreadyApplied) print("no earlier application to this job");
  for (const p of check.priorApplications) print(describePriorApplication(p));
  return { check, exitCode };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = runApplyCheck(parseApplyCheckArgs(process.argv.slice(2))).exitCode;
  } catch (e) {
    console.error(`apply:check: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
