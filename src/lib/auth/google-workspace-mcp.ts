// #490: one Google OAuth path for gigradar's Gmail sources and the
// self-hosted google-workspace MCP (taylorwilsdon/google_workspace_mcp,
// run as `uvx workspace-mcp`). The MCP is started with the same OAuth
// client gigradar's mailbox setup uses (the `env:` refs on the Gmail
// source, resolved into the child's environment only) and is limited to
// the same scopes as the mailbox grant: read mail, drafts, read calendar,
// plus label-and-file when the mailbox files receipts. Never send.
//
// So a mailbox signs in once, the launcher can seed the MCP's credentials
// directory from gigradar's stored token set. That directory is a fresh
// 0700 temp dir holding one 0600 file, removed when the MCP exits; it is
// the one place a resolved token is written outside gigradar's own token
// store, because the MCP reads credentials only from files. Nothing here
// logs or returns a resolved value.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { SourceConfig } from "../types.js";
import type { OAuthTokenSet } from "./oauth2.js";
import { GMAIL_PROVIDER, grantedScopes, missingGmailScopes, movesMail } from "./oauth-providers/gmail.js";

export const WORKSPACE_MCP_PACKAGE = "workspace-mcp";

/**
 * The MCP's `--permissions` entries for a mailbox. `+` joins grant only the
 * named levels' scopes: `readonly+drafts` is gmail.readonly + gmail.compose,
 * `organize` adds gmail.modify. `send` and `full` are never asked for.
 */
export function workspaceMcpPermissions(source: Pick<SourceConfig, "settings">): string[] {
  return [movesMail(source) ? "gmail:readonly+drafts+organize" : "gmail:readonly+drafts", "calendar:readonly"];
}

/** Arguments for `uvx`. `--single-user` makes the MCP use the one seeded credential file. */
export function workspaceMcpArgs(source: Pick<SourceConfig, "settings">, opts: { singleUser: boolean }): string[] {
  return [WORKSPACE_MCP_PACKAGE, "--permissions", ...workspaceMcpPermissions(source), ...(opts.singleUser ? ["--single-user"] : [])];
}

export interface WorkspaceMcpClient {
  clientId: string;
  clientSecret: string;
}

/**
 * The child's environment: the parent's, plus the shared OAuth client and,
 * when given, the credentials directory and mailbox address. Never print it.
 */
export function workspaceMcpEnv<E extends Record<string, string | undefined>>(
  base: E,
  client: WorkspaceMcpClient,
  opts: { credentialsDir?: string; email?: string } = {},
): E {
  return {
    ...base,
    GOOGLE_OAUTH_CLIENT_ID: client.clientId,
    GOOGLE_OAUTH_CLIENT_SECRET: client.clientSecret,
    ...(opts.credentialsDir ? { WORKSPACE_MCP_CREDENTIALS_DIR: opts.credentialsDir } : {}),
    ...(opts.email ? { USER_GOOGLE_EMAIL: opts.email } : {}),
  };
}

/** The MCP's file name for a user: Python's `quote(email, safe="@._-")` plus `.json`. */
export function credentialFileName(email: string): string {
  const safe = /[A-Za-z0-9_.\-~@]/;
  let out = "";
  for (const ch of email) {
    out += safe.test(ch) ? ch : Array.from(Buffer.from(ch, "utf8"), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
  }
  return `${out}.json`;
}

/** The MCP's credential file body for one token set (expiry as naive UTC, as google-auth expects). */
export function workspaceMcpCredential(tokens: OAuthTokenSet, client: WorkspaceMcpClient) {
  return {
    token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    token_uri: GMAIL_PROVIDER.tokenUrl,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    scopes: grantedScopes(tokens.scope),
    expiry: tokens.expiresAt > 0 ? new Date(tokens.expiresAt).toISOString().replace(/Z$/, "") : null,
  };
}

const SEED_PREFIX = "gigradar-workspace-mcp-";
const OWNER_FILE = "owner.pid";

/**
 * Writes the one credential file into a new 0700 temp dir and returns the
 * dir and a cleanup that removes it. The dir also records the launcher's
 * pid, so a later start can sweep it if that launcher died without
 * cleaning up. A failed write leaves nothing behind. Only the path is ever
 * reported.
 */
export function seedWorkspaceMcpCredentials(
  email: string,
  tokens: OAuthTokenSet,
  client: WorkspaceMcpClient,
  tmpRoot: string = os.tmpdir(),
  pid: number = process.pid,
): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(tmpRoot, SEED_PREFIX));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(path.join(dir, OWNER_FILE), String(pid), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, credentialFileName(email)), JSON.stringify(workspaceMcpCredential(tokens, client)), { mode: 0o600 });
  } catch (err) {
    cleanup();
    throw err;
  }
  return { dir, cleanup };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Removes seeded dirs left by launchers that are no longer running (killed
 * with SIGKILL, say). A dir whose launcher is still alive, such as another
 * agent session's MCP, is kept. Returns how many were removed.
 */
export function sweepStaleWorkspaceMcpDirs(
  tmpRoot: string = os.tmpdir(),
  isAlive: (pid: number) => boolean = alive,
  now: number = Date.now(),
): number {
  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(tmpRoot);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith(SEED_PREFIX)) continue;
    const dir = path.join(tmpRoot, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) continue;
    try {
      const pid = Number.parseInt(fs.readFileSync(path.join(dir, OWNER_FILE), "utf8"), 10);
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) continue;
    } catch {
      // No owner file: a seed that died before writing it, or one being written right now.
      if (now - stat.mtimeMs < 60_000) continue;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/** Why a stored grant can't be handed to the MCP as is, or null when it can. Scope names only. */
export function workspaceMcpGrantProblem(source: Pick<SourceConfig, "settings">, tokens: OAuthTokenSet | undefined): string | null {
  if (!tokens?.refreshToken) return "this mailbox is not signed in to Google yet; connect it under Settings > Gmail first";
  const missing = missingGmailScopes(source, tokens.scope);
  if (missing.length > 0) return `this mailbox's grant lacks ${missing.join(", ")}; press Re-grant under Settings > Gmail`;
  return null;
}
