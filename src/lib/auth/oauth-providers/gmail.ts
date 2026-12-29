// email-digest-ingestion epic, gmail-oauth-provider-callback story. The
// first concrete OAuthProvider registered against oauth2.ts's generic
// mechanism — not the only one this repo is built to support, see
// oauth2.ts's own header comment.
import type { OAuthProvider } from "../oauth2.js";
import type { SourceConfig } from "../../types.js";

export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
/**
 * Create and edit drafts (#490). Google also lets this scope send (and send drafts) through the API: "no send" comes
 * from gigradar sending only via GMAIL_SEND_PROVIDER, the MCP launcher leaving out send tools, and guard/send_guard.py.
 */
export const GMAIL_COMPOSE_SCOPE = "https://www.googleapis.com/auth/gmail.compose";
export const CALENDAR_READONLY_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
/** Lets gigradar label and archive mail (it also covers reading). Asked for only by `gmailScopesFor` when filing is on. */
export const GMAIL_MODIFY_SCOPE = "https://www.googleapis.com/auth/gmail.modify";
export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";

/**
 * What every mailbox's own grant asks for (#490): read mail, write drafts,
 * read the calendar. The same set is what the google-workspace MCP launcher
 * is limited to (`src/lib/auth/google-workspace-mcp.ts`), so one sign-in
 * serves both. `gmail.send` is never part of it.
 */
export const GMAIL_DEFAULT_SCOPES: readonly string[] = [GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE];

export const GMAIL_PROVIDER: OAuthProvider = {
  id: "gmail",
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  scope: GMAIL_DEFAULT_SCOPES.join(" "),
  clientIdSetting: "gmailClientId",
  clientSecretSetting: "gmailClientSecret",
};

/**
 * The separate, opt-in grant behind "Enable scheduling sends". It is stored
 * under its own provider id, so the mailbox's shared grant (and the MCP
 * launcher, which reads only that one) never holds `gmail.send`.
 */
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

/** True when this mailbox's owner asked for receipts to be moved for real (#295): filing is on and it is not a dry run. */
export function movesMail(source: Pick<SourceConfig, "settings">): boolean {
  return source.settings?.fileReceipts === true && source.settings?.fileReceiptsDryRun !== true;
}

/** The scopes one mailbox's shared grant should hold: the default set, plus `gmail.modify` when it files receipts for real. */
export function gmailScopesFor(source: Pick<SourceConfig, "settings"> | undefined): string[] {
  return source && movesMail(source) ? [...GMAIL_DEFAULT_SCOPES, GMAIL_MODIFY_SCOPE] : [...GMAIL_DEFAULT_SCOPES];
}

/**
 * The provider to connect (or re-grant) one mailbox with: the default
 * scopes, plus `gmail.modify` when that mailbox has receipt filing turned
 * on. Works on the raw source: it reads two booleans.
 */
export function gmailProviderFor(source: Pick<SourceConfig, "settings"> | undefined): OAuthProvider {
  return source && movesMail(source) ? { ...GMAIL_PROVIDER, scope: gmailScopesFor(source).join(" ") } : GMAIL_PROVIDER;
}

/** The scopes a stored grant's space-separated `scope` string holds. */
export function grantedScopes(scope: string | undefined): string[] {
  return (scope ?? "").split(/\s+/).filter(Boolean);
}

/** The scopes this mailbox should hold that its stored grant lacks: non-empty means a re-grant is due. */
export function missingGmailScopes(source: Pick<SourceConfig, "settings"> | undefined, scope: string | undefined): string[] {
  const granted = new Set(grantedScopes(scope));
  // gmail.modify covers reading, so a filing grant from before #490 is not short of gmail.readonly.
  if (granted.has(GMAIL_MODIFY_SCOPE)) granted.add(GMAIL_READONLY_SCOPE);
  return gmailScopesFor(source).filter((s) => !granted.has(s));
}

const SCOPE_LABELS: Record<string, string> = {
  [GMAIL_READONLY_SCOPE]: "Read mail",
  [GMAIL_COMPOSE_SCOPE]: "Drafts",
  [CALENDAR_READONLY_SCOPE]: "Read calendar",
  [GMAIL_MODIFY_SCOPE]: "Label and file",
  [GMAIL_SEND_SCOPE]: "Send",
};

/** A short name for a Google scope, for the mailbox health rows; an unknown scope shows its last path segment. */
export function scopeLabel(scope: string): string {
  return SCOPE_LABELS[scope] ?? scope.replace(/^https:\/\/www\.googleapis\.com\/auth\//, "");
}
