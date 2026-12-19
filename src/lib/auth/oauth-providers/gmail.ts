// email-digest-ingestion epic, gmail-oauth-provider-callback story. The
// first concrete OAuthProvider registered against oauth2.ts's generic
// mechanism — not the only one this repo is built to support, see
// oauth2.ts's own header comment.
import type { OAuthProvider } from "../oauth2.js";
import type { SourceConfig } from "../../types.js";

/**
 * Read-only, least-privilege scope: this is the standard mailbox
 * connection unless its owner turned receipt filing on
 * (`gmailProviderFor` below is the one place a wider scope is asked for).
 */
export const GMAIL_PROVIDER: OAuthProvider = {
  id: "gmail",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  scope: "https://www.googleapis.com/auth/gmail.readonly",
  clientIdSetting: "gmailClientId",
  clientSecretSetting: "gmailClientSecret",
};

export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
export const GMAIL_SEND_PROVIDER: OAuthProvider = {
  ...GMAIL_PROVIDER,
  id: "gmail-send",
  scope: `${GMAIL_SEND_SCOPE} https://www.googleapis.com/auth/userinfo.email`,
};

/** Every registered OAuthProvider, keyed by id — the [provider] route param looks itself up here; an unknown id is a 404, not a crash. */
export const OAUTH_PROVIDERS: Record<string, OAuthProvider> = {
  gmail: GMAIL_PROVIDER,
  "gmail-send": GMAIL_SEND_PROVIDER,
};

/** Lets gigradar label and archive mail (it also covers reading). Asked for only by `gmailProviderFor`. */
export const GMAIL_MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify";

/** True when this mailbox's owner asked for receipts to be moved for real (#295): filing is on and it is not a dry run. */
export function movesMail(source: Pick<SourceConfig, "settings">): boolean {
  return source.settings?.fileReceipts === true && source.settings?.fileReceiptsDryRun !== true;
}

/**
 * The provider to connect one mailbox with: read-only, unless that mailbox
 * has receipt filing turned on, in which case Google is asked for
 * `gmail.modify` instead. Works on the raw source: it reads two booleans.
 */
export function gmailProviderFor(source: Pick<SourceConfig, "settings"> | undefined): OAuthProvider {
  return source && movesMail(source) ? { ...GMAIL_PROVIDER, scope: GMAIL_MODIFY_SCOPE } : GMAIL_PROVIDER;
}
