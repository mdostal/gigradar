// email-digest-ingestion epic, gmail-oauth-provider-callback story. The
// first concrete OAuthProvider registered against oauth2.ts's generic
// mechanism — not the only one this repo is built to support, see
// oauth2.ts's own header comment.
import type { OAuthProvider } from "../oauth2.js";

/** The independent read-only mailbox connection. */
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
