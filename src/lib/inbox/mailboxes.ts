import { hasPortunusCredentials, portunusProblem } from "../config/portunus.js";
// Connected mailboxes (#294). A mailbox is a source row: a Gmail connection
// (`kind: "gmail-digest"`, an OAuth grant kept per source id) or an IMAP
// login (`kind: "imap-mailbox"`, an app password named by an env var).
// Each has its own credentials and its own health (`mailbox_runs`).
import { listIssues, raiseIssue, resolveIssue } from "../notify/issues.js";
import { recordSourceFailure, recordSourceSuccess } from "../notify/outages.js";
import type { DbOption } from "../store/gigs.js";
import { getDb } from "../store/db.js";
import {
  applicationsBySentFrom, latestMailboxRuns, recordMailboxRun,
  type MailboxRunOutcome, type StoredMailboxRun,
} from "../store/mailbox-runs.js";
import type { SourceConfig } from "../types.js";
import { sweepGmailFollowups } from "./gmail-sweep.js";
import { ImapSignInError } from "./imap-client.js";
import { imapMailboxAddress, sweepImapFollowups, type ImapOptions } from "./imap-sweep.js";
import { fileReceipts, receiptFilingSettings, type FilingOptions, type FilingResult } from "./receipt-filing.js";

/** The `issues.source` of every mailbox problem this module's callers raise. */
export const MAILBOX_ISSUE_SOURCE = "mailbox";

/**
 * The `issues.source` of "this Gmail grant cannot file receipts" (#487).
 * Not MAILBOX_ISSUE_SOURCE: a read that works resolves those, and filing
 * only runs after a read that worked.
 */
export const RECEIPT_FILING_ISSUE_SOURCE = "receipt-filing";

export function isMailboxSource(source: Pick<SourceConfig, "kind" | "settings">): boolean {
  return source.kind === "imap-mailbox" || (source.kind === "gmail-digest" &&
    source.settings?.digestMailboxId === undefined && source.settings?.digestAccess !== "browser");
}

/**
 * True when a read failed because the mailbox's grant no longer works and
 * only the owner can fix it: no Gmail connection, a refresh Google refused,
 * a 401 from the Gmail API, or an IMAP server that refused the sign-in.
 */
export function isSignInError(error: unknown): boolean {
  if (error instanceof ImapSignInError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /no gmail connection found/i.test(message) ||
    /oauth2: token request to .* failed \((?:400|401)\)/i.test(message) ||
    /Gmail API request failed \(401\b/i.test(message);
}

export interface MailboxSweepResult {
  sourceId: string;
  mailbox: string | null;
  outcome: MailboxRunOutcome;
  /** A src/lib-authored message; never a credential. */
  error?: string;
  /** What receipt filing did after this read; absent when the mailbox has filing off or the read failed. */
  filing?: FilingResult;
}

export type SweepOptions = ImapOptions & Pick<FilingOptions, "gmailAccess"> & {
  /** Gmail only: re-read back to the oldest application instead of the recent window (#454). */
  fullHistory?: boolean;
  sweepGmail?: typeof sweepGmailFollowups;
  sweepImap?: typeof sweepImapFollowups;
};

/** Runs one read of a mailbox, records it in `mailbox_runs`, and on success resolves that mailbox's open sign-in issue. Never throws. */
export async function recordMailboxRead(
  source: SourceConfig,
  read: () => Promise<string>,
  opts: DbOption & { now?: number } = {},
): Promise<MailboxSweepResult> {
  const db = opts.db ?? getDb();
  const ranAt = new Date(opts.now ?? Date.now()).toISOString();
  try {
    const mailbox = await read();
    recordMailboxRun({ sourceId: source.id, outcome: "ok", mailbox, ranAt }, { db });
    recordSourceSuccess(source.id, "mailbox", { db, now: ranAt });
    for (const issue of listIssues({ open: true }, { db })) {
      if (issue.source === MAILBOX_ISSUE_SOURCE && issue.context?.sourceId === source.id) resolveIssue(issue.id, { db, now: ranAt });
    }
    return { sourceId: source.id, mailbox, outcome: "ok" };
  } catch (e) {
    const error = hasPortunusCredentials(source)
      ? portunusProblem(source) ?? "Portunus-backed mailbox read failed. Check the mailbox and Settings → Plugins."
      : e instanceof Error ? e.message : String(e);
    const outcome: MailboxRunOutcome = isSignInError(e) ? "needs-sign-in" : "failed";
    const mailbox = (source.kind === "imap-mailbox" ? imapMailboxAddress(source) : undefined) ?? null;
    recordMailboxRun({ sourceId: source.id, outcome, mailbox, error, ranAt }, { db });
    recordSourceFailure({ sourceId: source.id, channel: "mailbox", needsSignIn: outcome === "needs-sign-in" }, { db, now: ranAt });
    return { sourceId: source.id, mailbox, outcome, error };
  }
}

/**
 * Reads one mailbox for replies and outcomes, and records how the read
 * went. Then, only if the mailbox's owner turned receipt filing on
 * (`settings.fileReceipts`), files the receipts that read found (#295).
 * Never throws: the outcome is the result. `source` must come from
 * `loadConfig()`.
 */
export async function sweepMailbox(source: SourceConfig, sweptMailboxes: Set<string>, opts: SweepOptions = {}): Promise<MailboxSweepResult> {
  const result = await recordMailboxRead(source, () => source.kind === "imap-mailbox"
    ? (opts.sweepImap ?? sweepImapFollowups)(source, sweptMailboxes, opts)
    : (opts.sweepGmail ?? sweepGmailFollowups)(source, sweptMailboxes, opts), opts);
  if (result.outcome !== "ok" || !result.mailbox) return result;
  const filing = receiptFilingSettings(source).enabled ? await fileReceipts(source, result.mailbox, opts) : undefined;
  try {
    await noteFilingPermission(source, result.mailbox, filing, opts);
  } catch {
    console.error(`gigradar mailboxes: could not record the receipt-filing permission issue for "${source.id}".`);
  }
  return filing ? { ...result, filing } : result;
}

/**
 * Keeps one open issue while a Gmail mailbox has filing on and a grant
 * without `gmail.modify` (#487), and resolves it once a receipt was moved
 * or filing is turned off. A sweep with nothing to move (or a dry run)
 * proves neither, so it leaves the issue as it is. raiseIssue's dedupe
 * makes a later sweep a no-op.
 */
async function noteFilingPermission(source: SourceConfig, mailbox: string, filing: FilingResult | undefined, opts: DbOption & { now?: number }): Promise<void> {
  const db = opts.db ?? getDb();
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const dedupeKey = `${RECEIPT_FILING_ISSUE_SOURCE}:gmail-modify:${source.id}`;
  if (filing?.needsModifyScope) {
    await raiseIssue({
      dedupeKey,
      severity: "warning",
      source: RECEIPT_FILING_ISSUE_SOURCE,
      title: `Mailbox needs gmail.modify for receipt filing: ${mailbox}`,
      message: `Receipt filing is on for ${mailbox}, but its Google connection can only read mail, so receipts are not filed. Open Mail settings and connect this mailbox to Google again to allow labelling and archiving.`,
      // Not `sourceId`: the scheduler resolves every issue carrying the id of
      // a source whose scan worked, and a Gmail digest source's scan says
      // nothing about this grant, so the issue would be raised anew each cycle.
      context: { mailboxSourceId: source.id, kind: source.kind, url: "/" },
      notify: { kind: "problem", title: "A mailbox needs one more Google permission to file receipts", body: "" },
    }, { db, now });
    return;
  }
  if (filing && filing.moved === 0) return;
  for (const issue of listIssues({ open: true }, { db })) {
    if (issue.dedupeKey === dedupeKey) resolveIssue(issue.id, { db, now });
  }
}

export type MailboxState = "connected" | "needs-sign-in" | "failing" | "not-checked";

export interface MailboxStatus {
  sourceId: string;
  kind: "gmail-digest" | "imap-mailbox";
  enabled: boolean;
  /** The mailbox's address when known: what the provider reported, or an IMAP username. */
  address: string | null;
  state: MailboxState;
  lastRun: StoredMailboxRun | null;
  lastOkAt: string | null;
}

export interface MailCoverage {
  mailboxes: MailboxStatus[];
  /** Enabled mailboxes whose last read worked. */
  connected: number;
  applications: number;
  /** Applications exist and no mailbox is being read: replies and outcomes are not seen. */
  outcomesUnread: boolean;
  /** Addresses applications were sent from that no connected mailbox receives mail for. */
  unreadAddresses: { address: string; applications: number }[];
}

/** What the dashboard says about mail nobody is reading; empty when there is nothing to say. */
export function mailCoverageNotices(coverage: MailCoverage): string[] {
  const notices: string[] = [];
  const count = (n: number) => `${n} ${n === 1 ? "application" : "applications"}`;
  if (coverage.outcomesUnread) {
    const why = coverage.mailboxes.length === 0 ? "no mailbox is connected" : "no connected mailbox can be read";
    notices.push(`Outcomes are not being read: you have ${count(coverage.applications)} and ${why}, so confirmations, rejections and interview invitations go unseen.`);
  }
  for (const { address, applications } of coverage.unreadAddresses) {
    notices.push(`${count(applications)} went out from ${address}, and no connected mailbox receives mail for that address: replies to it are not seen.`);
  }
  return notices;
}

/**
 * What mail gigradar can see. Works on the raw config (`readRawConfig()`):
 * it reads ids, kinds and the IMAP username only, never a secret.
 */
export function mailCoverage(sources: readonly SourceConfig[], opts: DbOption = {}): MailCoverage {
  const db = opts.db ?? getDb();
  const health = new Map(latestMailboxRuns({ db }).map((h) => [h.sourceId, h]));
  const mailboxes: MailboxStatus[] = sources.filter(isMailboxSource).map((source) => {
    const runs = health.get(source.id);
    const last = runs?.last ?? null;
    return {
      sourceId: source.id,
      kind: source.kind as MailboxStatus["kind"],
      enabled: source.enabled,
      address: runs?.lastOk?.mailbox ?? last?.mailbox ?? (source.kind === "imap-mailbox" ? imapMailboxAddress(source) ?? null : null),
      state: !last ? "not-checked" : last.outcome === "ok" ? "connected" : last.outcome === "needs-sign-in" ? "needs-sign-in" : "failing",
      lastRun: last,
      lastOkAt: runs?.lastOk?.ranAt ?? null,
    };
  });
  const read = mailboxes.filter((m) => m.enabled && m.state === "connected");
  const readAddresses = new Set(read.map((m) => m.address).filter((a): a is string => !!a));
  const { n: applications } = db.prepare("SELECT count(*) AS n FROM applications").get() as { n: number };
  return {
    mailboxes,
    connected: read.length,
    applications,
    outcomesUnread: applications > 0 && read.length === 0,
    unreadAddresses: applicationsBySentFrom({ db }).filter((row) => !readAddresses.has(row.address)),
  };
}
