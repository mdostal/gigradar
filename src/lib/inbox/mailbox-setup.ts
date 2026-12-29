import { loadConfig } from "../config/load.js";
import { portunusProblem } from "../config/portunus.js";
// Guided mailbox setup (#294): builds a mailbox's source row and verifies a
// connection with one read. Everything here works on the raw config
// (`readRawConfig()`): a credential is resolved from `.env` only for the one
// read that needs it, and is never returned, logged or written to config.
import { resolveOAuthClientCredentials } from "../auth/oauth-credentials.js";
import { GMAIL_PROVIDER, GMAIL_SEND_PROVIDER, grantedScopes, missingGmailScopes } from "../auth/oauth-providers/gmail.js";
import { getValidAccessToken, loadTokenSet } from "../auth/oauth2.js";
import { sessionBackendFrom } from "../auth/session-backend.js";
import { readEnvVar } from "../config/env-store.js";
import { gmailApiFetch } from "../sources/gmail-digest-source.js";
import type { DbOption } from "../store/gigs.js";
import type { SourceConfig } from "../types.js";
import { imapMailboxAddress, verifyImapMailbox, type ImapOptions } from "./imap-sweep.js";
import { isMailboxSource, recordMailboxRead, type MailboxSweepResult } from "./mailboxes.js";
import { undoMailMove, type GmailAccess, type UndoResult } from "./receipt-filing.js";

/** The env vars one Google OAuth client is kept under; every Gmail mailbox can share it. */
export const GMAIL_CLIENT_ID_VAR = "GMAIL_OAUTH_CLIENT_ID";
export const GMAIL_CLIENT_SECRET_VAR = "GMAIL_OAUTH_CLIENT_SECRET";

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ENV_REF = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;

/** The env var an IMAP mailbox's app password is kept under. */
export function imapPasswordVar(sourceId: string): string {
  return `IMAP_PASSWORD_${sourceId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/** A source id for a mailbox: lower-case letters, digits and dashes. */
export function mailboxIdFrom(label: string): string {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
}

export type NewMailbox =
  | { kind: "gmail"; id: string }
  | { kind: "imap"; id: string; host: string; port?: number; user: string };

/** The source row for a new mailbox. Secrets are `env:` references only. Throws a message fit to show the owner. */
export function mailboxSourceFrom(input: NewMailbox): SourceConfig {
  if (!SOURCE_ID.test(input.id)) {
    throw new Error("gigradar mail: a mailbox needs a short name made of lower-case letters, digits and dashes.");
  }
  if (input.kind === "gmail") {
    return {
      id: input.id,
      enabled: true,
      kind: "gmail-digest",
      settings: { gmailClientId: `env:${GMAIL_CLIENT_ID_VAR}`, gmailClientSecret: `env:${GMAIL_CLIENT_SECRET_VAR}` },
    };
  }
  const host = input.host.trim();
  const user = input.user.trim();
  const port = input.port ?? 993;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(host)) throw new Error("gigradar mail: enter the IMAP server's host name, for example imap.example.com.");
  if (!user) throw new Error("gigradar mail: enter the username you sign in to the mailbox with (usually the address).");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("gigradar mail: the IMAP port must be a number between 1 and 65535.");
  return {
    id: input.id,
    enabled: true,
    kind: "imap-mailbox",
    settings: { imapHost: host, imapPort: port, imapUser: user, imapPassword: `env:${imapPasswordVar(input.id)}` },
  };
}

export type VerifyOptions = DbOption & {
  now?: number;
  connect?: ImapOptions["connect"];
  /** Test seam: this mailbox's Gmail grant, for a move or an undo. */
  gmailAccess?: (source: SourceConfig) => Promise<GmailAccess>;
  /** Test seam: the one Gmail read. Returns the mailbox's address. */
  readGmailAddress?: (source: SourceConfig) => Promise<string>;
  readEnv?: (name: string) => string | undefined;
};

async function gmailAddress(source: SourceConfig): Promise<string> {
  const { clientId, clientSecret } = resolveOAuthClientCredentials(source.id, GMAIL_PROVIDER);
  const token = await getValidAccessToken(GMAIL_PROVIDER, source.id, sessionBackendFrom(source), clientId, clientSecret);
  const profile = await gmailApiFetch("/profile", token) as { emailAddress?: string };
  if (!profile.emailAddress) throw new Error("gigradar mail: Gmail did not report this mailbox's address.");
  return profile.emailAddress.toLowerCase();
}

/** The IMAP mailbox's row with its app password read from `.env`, for one connection. Never returned to a caller outside this file. */
function withImapPassword(source: SourceConfig, opts: VerifyOptions): SourceConfig {
  if (typeof source.settings?.imapPassword === "string" && source.settings.imapPassword.startsWith("portunus:")) {
    const row = loadConfig().sources.find(s => s.id === source.id && s.kind === "imap-mailbox");
    if (!row) throw new Error("Mailbox no longer configured.");
    const problem = portunusProblem(row);
    if (problem) throw new Error(problem);
    return row;
  }
  const reference = typeof source.settings?.imapPassword === "string" ? ENV_REF.exec(source.settings.imapPassword)?.[1] : undefined;
  const password = reference ? (opts.readEnv ?? readEnvVar)(reference) : undefined;
  if (!password) throw new Error(`gigradar mail: mailbox "${source.id}" has no app password set yet. Enter one and verify again.`);
  return { ...source, settings: { ...source.settings, imapPassword: password } };
}

/** This Gmail mailbox's access token and the scope it was granted with. */
export async function gmailGrant(source: SourceConfig): Promise<GmailAccess> {
  const { clientId, clientSecret } = resolveOAuthClientCredentials(source.id, GMAIL_PROVIDER);
  const backend = sessionBackendFrom(source);
  // The token first: reading it may refresh the stored grant.
  const token = await getValidAccessToken(GMAIL_PROVIDER, source.id, backend, clientId, clientSecret);
  return { token, scope: (await loadTokenSet(GMAIL_PROVIDER, source.id, backend)).scope };
}

/** The scope a Gmail mailbox's stored grant has; undefined when it is not connected. Reads the stored grant only. */
export async function storedGmailScope(source: SourceConfig): Promise<string | undefined> {
  try {
    return (await loadTokenSet(GMAIL_PROVIDER, source.id, sessionBackendFrom(source))).scope;
  } catch {
    return undefined;
  }
}

/** What one Gmail mailbox's stored grants allow (#490). Scope names only: no token ever leaves this file. */
export interface GmailGrantSummary {
  /** The scopes the mailbox's shared grant holds; empty when it is not connected. */
  granted: string[];
  /** The scopes it should hold and lacks: non-empty means a re-grant is due. */
  missing: string[];
  /** The separate, opt-in scheduling-send grant is stored. */
  sendGranted: boolean;
}

/** The stored grant of every Gmail mailbox in `sources` (raw rows), keyed by source id. Reads stored grants only; never throws. */
export async function gmailGrantOverview(
  sources: readonly SourceConfig[],
  load: typeof loadTokenSet = loadTokenSet,
): Promise<Record<string, GmailGrantSummary>> {
  const scopeOf = async (provider: typeof GMAIL_PROVIDER, source: SourceConfig) => {
    try {
      const { scope, refreshToken } = await load(provider, source.id, sessionBackendFrom(source));
      // A Portunus disconnect leaves an emptied token set behind (oauth2.ts deleteTokenSet).
      return refreshToken ? scope : undefined;
    } catch {
      return undefined;
    }
  };
  const out: Record<string, GmailGrantSummary> = {};
  for (const source of sources) {
    if (source.kind !== "gmail-digest" || !isMailboxSource(source)) continue;
    const scope = await scopeOf(GMAIL_PROVIDER, source);
    out[source.id] = {
      granted: grantedScopes(scope),
      missing: scope === undefined ? [] : missingGmailScopes(source, scope),
      sendGranted: (await scopeOf(GMAIL_SEND_PROVIDER, source)) !== undefined,
    };
  }
  return out;
}

/**
 * Puts a filed receipt back in its inbox (#295). `source` is the RAW row of
 * the mailbox the move was made in. Never throws.
 */
export async function undoMailboxMove(source: SourceConfig, moveId: number, opts: VerifyOptions = {}): Promise<UndoResult> {
  let resolved = source;
  if (source.kind === "imap-mailbox") {
    try {
      resolved = withImapPassword(source, opts);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : "The mailbox could not be reached." };
    }
  }
  return undoMailMove(resolved, moveId, { db: opts.db, now: opts.now, connect: opts.connect, gmailAccess: opts.gmailAccess ?? gmailGrant });
}

/**
 * Verifies a mailbox with one read (Gmail: the account's profile; IMAP:
 * sign in and open the inbox read-only) and records the result as the
 * mailbox's health. `source` is the RAW row. Never throws.
 */
export function verifyMailbox(source: SourceConfig, opts: VerifyOptions = {}): Promise<MailboxSweepResult> {
  return recordMailboxRead(source, async () => {
    if (source.kind !== "imap-mailbox") return (opts.readGmailAddress ?? gmailAddress)(source);
    const resolved = withImapPassword(source, opts);
    try {
      await verifyImapMailbox(resolved, { connect: opts.connect });
    } catch (error) {
      if (typeof source.settings?.imapPassword === "string" && source.settings.imapPassword.startsWith("portunus:")) {
        throw new Error("Portunus-backed mailbox verification failed.");
      }
      throw error;
    }
    return imapMailboxAddress(source) ?? source.id;
  }, opts);
}
