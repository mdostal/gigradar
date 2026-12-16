// The history import as the CLI and the MCP tool run it (#442): read the
// LinkedIn export and the cohort file from disk, read the owner's Gmail
// mailboxes back to a date, and hand it all to importApplicationHistory().
//
// Mail is read only when `gmailSince` is given; only then is the config
// resolved (loadConfig(), for the mailboxes' OAuth clients). Nothing from it
// is returned or printed: the result names mailboxes by source id and
// address, and a failed read reports the Gmail API status only. The
// owner adds mail platforms and noise patterns in `config.historyImport`.
import fs from "node:fs";
import { parseGmailMessage } from "../inbox/gmail-sweep.js";
import { isMailboxSource } from "../inbox/mailboxes.js";
import { getGmailAccessToken, gmailApiFetch, type GmailMessage, type GmailMessagesListResponse } from "../sources/gmail-digest-source.js";
import type { ApplicationCohortInput } from "../store/application-cohorts.js";
import type { DbOption } from "../store/gigs.js";
import type { Config, SourceConfig } from "../types.js";
import type { InboxMessage } from "../inbox/classify.js";
import {
  DEFAULT_MAIL_PLATFORMS,
  historyMailOptions,
  importApplicationHistory,
  type HistoryImportReport,
  type HistoryMailOptions,
  type HistoryMailbox,
  type MailPlatform,
} from "./importers.js";

/** Phrases a receipt or a rejection carries; with the platforms' senders, the Gmail search. */
const HISTORY_MAIL_PHRASES = [
  "your application", "application was sent", "thank you for applying", "thanks for applying",
  "received your application", "application received", "application submitted",
  "unfortunately", "other candidates", "not to move forward", "not be moving forward",
];

/** The Gmail search for history mail after `since` (`YYYY-MM-DD`). */
export function historyMailQuery(since: string, platforms: readonly MailPlatform[] = DEFAULT_MAIL_PLATFORMS): string {
  const senders = platforms.flatMap((p) => p.domains).filter((d) => d.includes(".")).map((d) => `from:${d}`);
  return `after:${since.replaceAll("-", "/")} {${[...HISTORY_MAIL_PHRASES.map((p) => `"${p}"`), ...senders].join(" ")}}`;
}

export interface GmailHistoryOptions {
  platforms?: readonly MailPlatform[];
  /** Stop after this many messages (default 5000). */
  maxMessages?: number;
  /** For tests: the Gmail API, `path` under `/gmail/v1/users/me`. */
  fetchJson?: (path: string) => Promise<unknown>;
}

/** Reads one Gmail mailbox's history mail since `since`. */
export async function readGmailHistory(source: SourceConfig, since: string, opts: GmailHistoryOptions = {}): Promise<HistoryMailbox> {
  let fetchJson = opts.fetchJson;
  if (!fetchJson) {
    const token = await getGmailAccessToken(source);
    const signal = AbortSignal.timeout(10 * 60_000);
    fetchJson = (path) => gmailApiFetch(path, token, signal);
  }
  const profile = await fetchJson("/profile") as { emailAddress?: string };
  const mailbox = profile.emailAddress?.toLowerCase();
  if (!mailbox) throw new Error(`mailbox "${source.id}": Gmail did not name the connected address`);
  const max = opts.maxMessages ?? 5000;
  const query = new URLSearchParams({ q: historyMailQuery(since, opts.platforms), maxResults: "100" });
  const messages: InboxMessage[] = [];
  for (;;) {
    const page = await fetchJson(`/messages?${query}`) as GmailMessagesListResponse;
    for (const { id } of page.messages ?? []) {
      if (messages.length >= max) return { mailbox, messages };
      const message = parseGmailMessage(await fetchJson(`/messages/${encodeURIComponent(id)}?format=full`) as GmailMessage);
      if (message) messages.push(message);
    }
    if (!page.nextPageToken) return { mailbox, messages };
    query.set("pageToken", page.nextPageToken);
  }
}

export interface HistoryImportArgs {
  /** Path of a LinkedIn export's `Jobs/Job Applications.csv`. */
  linkedinCsvPath?: string;
  /** Read mail received on or after this date (`YYYY-MM-DD`). */
  gmailSince?: string;
  /** Only these mailbox source ids (default: every enabled Gmail mailbox). */
  mailboxes?: string[];
  /** Cohorts to store with the import. */
  upsertCohort?: ApplicationCohortInput | ApplicationCohortInput[];
  /** Path of a JSON file holding a cohort or a list of them. */
  cohortPath?: string;
  dryRun?: boolean;
}

export interface HistoryImportRun {
  report: HistoryImportReport;
  /** The mailboxes read: source id, address and messages read. */
  mailboxesRead: { sourceId: string; mailbox: string; messages: number }[];
  /** Mailboxes that could not be read, and why (no secrets: the API status or a setup hint). */
  mailboxErrors: { sourceId: string; error: string }[];
}

export interface HistoryRunDeps {
  readFile?: (path: string) => string;
  /** Resolves the config; called only when mail is read. */
  loadConfig?: () => Config;
  readMailbox?: (source: SourceConfig, since: string, opts: GmailHistoryOptions) => Promise<HistoryMailbox>;
}

function sinceDate(value: string): string {
  const day = value.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    throw new Error(`"gmailSince" must be a YYYY-MM-DD date`);
  }
  return day;
}

/** Runs one history import as asked, reading the files and the mail it names. */
export async function runApplicationHistoryImport(args: HistoryImportArgs, deps: HistoryRunDeps = {}, opts: DbOption = {}): Promise<HistoryImportRun> {
  const readFile = deps.readFile ?? ((path: string) => fs.readFileSync(path, "utf8"));
  if (!args.linkedinCsvPath && !args.gmailSince && !args.upsertCohort && !args.cohortPath) {
    throw new Error("nothing to import: give a LinkedIn CSV path, a Gmail since date or a cohort");
  }
  const linkedinCsv = args.linkedinCsvPath ? readFile(args.linkedinCsvPath) : undefined;
  const cohorts: ApplicationCohortInput[] = [args.upsertCohort ?? []].flat();
  if (args.cohortPath) {
    const parsed = JSON.parse(readFile(args.cohortPath)) as ApplicationCohortInput | ApplicationCohortInput[];
    cohorts.push(...[parsed].flat());
  }

  const mail: HistoryMailbox[] = [];
  const mailboxesRead: HistoryImportRun["mailboxesRead"] = [];
  const mailboxErrors: HistoryImportRun["mailboxErrors"] = [];
  let mailOptions: HistoryMailOptions = {};
  if (args.gmailSince) {
    const since = sinceDate(args.gmailSince);
    const config = (deps.loadConfig ?? (await import("../config/load.js")).loadConfig)();
    // The owner's platforms and noise patterns (config.historyImport) add to the built-in ones.
    mailOptions = historyMailOptions(config.historyImport);
    const sources = config.sources.filter((s) => s.enabled && s.kind === "gmail-digest" && isMailboxSource(s) &&
      (!args.mailboxes?.length || args.mailboxes.includes(s.id)));
    if (args.mailboxes?.length) {
      for (const id of args.mailboxes.filter((id) => !sources.some((s) => s.id === id))) {
        mailboxErrors.push({ sourceId: id, error: "no enabled Gmail mailbox source with this id" });
      }
    }
    const read = deps.readMailbox ?? readGmailHistory;
    for (const source of sources) {
      try {
        const box = await read(source, since, { platforms: mailOptions.platforms });
        mail.push(box);
        mailboxesRead.push({ sourceId: source.id, mailbox: box.mailbox, messages: box.messages.length });
      } catch (e) {
        mailboxErrors.push({ sourceId: source.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  const report = importApplicationHistory({ linkedinCsv, mail, cohorts, dryRun: args.dryRun, ...mailOptions }, opts);
  return { report, mailboxesRead, mailboxErrors };
}
