"use server";

// Mail connection setup (#294): the Server Actions behind /config/mail.
// Every read here is of the RAW config (`readRawConfig()`); a secret goes
// into `.env` through `setEnvVar()` and is never returned to the client.
import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { GMAIL_MODIFY_SCOPE, GMAIL_PROVIDER, GMAIL_SEND_PROVIDER, movesMail } from "@/lib/auth/oauth-providers/gmail";
import { deleteTokenSet } from "@/lib/auth/oauth2";
import { SchedulingPolicySchema } from "@/lib/config/schema";
import { sessionBackendFrom } from "@/lib/auth/session-backend";
import { readEnvVar, setEnvVar } from "@/lib/config/env-store";
import { readRawConfig, saveConfig } from "@/lib/config/save";
import {
  GMAIL_CLIENT_ID_VAR, GMAIL_CLIENT_SECRET_VAR, imapPasswordVar, mailboxSourceFrom, storedGmailScope, undoMailboxMove, verifyMailbox, type NewMailbox,
} from "@/lib/inbox/mailbox-setup";
import { isMailboxSource } from "@/lib/inbox/mailboxes";
import { DEFAULT_RECEIPT_LABEL, receiptLabelProblem } from "@/lib/inbox/receipt-filing";
import { getMailMove } from "@/lib/store/mail-moves";
import type { SourceConfig } from "@/lib/types";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

function rawSources(): SourceConfig[] {
  const raw = readRawConfig();
  return (Array.isArray(raw.sources) ? raw.sources : []).filter(
    (s): s is SourceConfig => typeof s === "object" && s !== null && typeof (s as SourceConfig).id === "string",
  );
}

function refresh(): void {
  revalidatePath("/");
}

function mailboxRow(sourceId: string): SourceConfig {
  const source = rawSources().find((s) => s.id === sourceId);
  if (!source || !isMailboxSource(source)) throw new Error(`gigradar mail: there is no mailbox named "${sourceId}".`);
  return source;
}

/** Saves the Google OAuth client every Gmail mailbox signs in through. Both values go to `.env`. */
export async function saveGmailClientAction(clientId: string, clientSecret: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  if (!clientId.trim() || !clientSecret.trim()) return actionErr(new Error("gigradar mail: paste both the client ID and the client secret."));
  for (const [name, value] of [[GMAIL_CLIENT_ID_VAR, clientId], [GMAIL_CLIENT_SECRET_VAR, clientSecret]] as const) {
    const written = setEnvVar(name, value.trim());
    if (!written.ok) return actionErr(new Error(written.error));
  }
  return actionOk(null);
}

export type AddMailboxInput = NewMailbox & { /** IMAP only: the app password, stored in `.env`. */ password?: string };

/** Adds a mailbox as its own source row. A Gmail mailbox still has to be connected; an IMAP one is ready to verify. */
export async function addMailboxAction(input: AddMailboxInput): Promise<ActionResult<{ sourceId: string }>> {
  enterProfile(await renderedProfile());
  try {
    const { password, ...mailbox } = input;
    const source = mailboxSourceFrom(mailbox);
    const sources = rawSources();
    if (sources.some((s) => s.id === source.id)) throw new Error(`gigradar mail: "${source.id}" is already in use. Pick another name.`);
    if (mailbox.kind === "gmail" && (!readEnvVar(GMAIL_CLIENT_ID_VAR) || !readEnvVar(GMAIL_CLIENT_SECRET_VAR))) {
      throw new Error("gigradar mail: save the Google OAuth client ID and secret first.");
    }
    if (mailbox.kind === "imap") {
      if (!password) throw new Error("gigradar mail: enter the app password for this mailbox.");
      const written = setEnvVar(imapPasswordVar(source.id), password);
      if (!written.ok) throw new Error(written.error);
    }
    const saved = saveConfig({ sources: [...readRawSourcesVerbatim(), source] });
    if (!saved.ok) throw new Error(saved.error);
    refresh();
    return actionOk({ sourceId: source.id });
  } catch (e) {
    return actionErr(e);
  }
}

/** The `sources` array exactly as stored, so a save puts every other row back unchanged. */
function readRawSourcesVerbatim(): unknown[] {
  const raw = readRawConfig();
  return Array.isArray(raw.sources) ? raw.sources : [];
}

/** Replaces an IMAP mailbox's app password (after the old one was revoked or expired). */
export async function setMailboxPasswordAction(sourceId: string, password: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const source = mailboxRow(sourceId);
    if (source.kind !== "imap-mailbox") throw new Error("gigradar mail: only an IMAP mailbox has an app password.");
    if (!password) throw new Error("gigradar mail: enter the new app password.");
    const reference = typeof source.settings?.imapPassword === "string" ? /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(source.settings.imapPassword)?.[1] : undefined;
    if (!reference) throw new Error(`gigradar mail: mailbox "${sourceId}" does not name an env var for its password.`);
    const written = setEnvVar(reference, password);
    if (!written.ok) throw new Error(written.error);
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

export interface VerifiedMailbox {
  outcome: "ok" | "needs-sign-in" | "failed";
  address: string | null;
  error?: string;
}

/** Verifies a mailbox with one read and records the result as its health. */
export async function verifyMailboxAction(sourceId: string): Promise<ActionResult<VerifiedMailbox>> {
  enterProfile(await renderedProfile());
  try {
    const result = await verifyMailbox(mailboxRow(sourceId));
    refresh();
    return actionOk({ outcome: result.outcome, address: result.mailbox, ...(result.error ? { error: result.error } : {}) });
  } catch (e) {
    return actionErr(e);
  }
}

/** Removes a mailbox's source row and, for Gmail, its stored grant. Its env vars are left in `.env`. */
export async function removeMailboxAction(sourceId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const source = mailboxRow(sourceId);
    if (source.kind === "gmail-digest") {
      await deleteTokenSet(GMAIL_SEND_PROVIDER, sourceId, sessionBackendFrom(source));
      await deleteTokenSet(GMAIL_PROVIDER, sourceId, sessionBackendFrom(source));
    }
    const saved = saveConfig({ sources: readRawSourcesVerbatim().filter((s) => (s as SourceConfig | null)?.id !== sourceId) });
    if (!saved.ok) throw new Error(saved.error);
    refresh();
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

export async function saveSchedulingPolicyAction(policy: unknown): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const result = saveConfig({ schedulingPolicy: SchedulingPolicySchema.parse(policy) });
    if (!result.ok) return actionErr(result.error);
    revalidatePath("/");
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

export interface ReceiptFilingInput {
  /** File receipts for this mailbox. Off unless this is true. */
  enabled: boolean;
  /** Only list what would move; change nothing in the mailbox. */
  dryRun: boolean;
  /** The label (Gmail) or folder (IMAP) receipts go under. */
  label: string;
}

/**
 * Saves one mailbox's receipt-filing choice (#295). `reconnect` is true when
 * a Gmail mailbox now needs a wider grant than the one it has: the owner
 * has to go through Google's consent screen again before anything moves.
 */
export async function saveReceiptFilingAction(sourceId: string, input: ReceiptFilingInput): Promise<ActionResult<{ reconnect: boolean }>> {
  enterProfile(await renderedProfile());
  try {
    const source = mailboxRow(sourceId);
    const label = input.label.trim() || DEFAULT_RECEIPT_LABEL;
    const problem = receiptLabelProblem(source.kind ?? "", label);
    if (problem) throw new Error(`gigradar mail: ${problem}`);
    const settings: Record<string, unknown> = { ...source.settings, receiptLabel: label };
    // Off is the absence of the setting, so a mailbox that never used this keeps a row with no trace of it.
    if (input.enabled === true) settings.fileReceipts = true; else delete settings.fileReceipts;
    if (input.dryRun === true) settings.fileReceiptsDryRun = true; else delete settings.fileReceiptsDryRun;
    if (label === DEFAULT_RECEIPT_LABEL) delete settings.receiptLabel;
    const next = { ...source, settings } as SourceConfig;
    const saved = saveConfig({ sources: readRawSourcesVerbatim().map((s) => ((s as SourceConfig | null)?.id === sourceId ? { ...(s as object), settings } : s)) });
    if (!saved.ok) throw new Error(saved.error);
    refresh();
    if (source.kind !== "gmail-digest" || !movesMail(next)) return actionOk({ reconnect: false });
    const scope = (await storedGmailScope(source)) ?? "";
    return actionOk({ reconnect: !scope.split(/\s+/).includes(GMAIL_MODIFY_SCOPE) });
  } catch (e) {
    return actionErr(e);
  }
}

/** Puts one filed receipt back in its inbox and takes the label off (#295). */
export async function undoMailMoveAction(moveId: number): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const move = Number.isInteger(moveId) ? getMailMove(moveId) : undefined;
    if (!move) throw new Error("gigradar mail: that move is not in the log.");
    const result = await undoMailboxMove(mailboxRow(move.sourceId), moveId);
    refresh();
    if (!result.ok) throw new Error(result.error);
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}
