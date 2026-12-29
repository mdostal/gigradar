// `npm run mcp:google-workspace [-- --source <id>] [--email <address>] [--no-seed] [--dry-run]`
//
// Starts the self-hosted google-workspace MCP (`uvx workspace-mcp`, stdio)
// on the same Google OAuth client as gigradar's Gmail mailbox (#490), with
// read mail + drafts + read calendar (+ label-and-file when the mailbox
// files receipts), never send. Register this command as the MCP's command in
// your agent client instead of `uvx workspace-mcp`.
//
// By default it hands the mailbox's existing sign-in to the MCP through a
// temp credentials dir that is removed when the MCP exits, so you sign in
// once, in gigradar. `--no-seed` skips that and leaves the MCP to its own
// sign-in. `--dry-run` prints the command with no values resolved.
// Messages go to stderr: stdout belongs to the MCP's stdio protocol.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

import { resolveOAuthClientCredentials } from "../src/lib/auth/oauth-credentials.js";
import { GMAIL_PROVIDER } from "../src/lib/auth/oauth-providers/gmail.js";
import { loadTokenSet, type OAuthTokenSet } from "../src/lib/auth/oauth2.js";
import { sessionBackendFrom } from "../src/lib/auth/session-backend.js";
import {
  seedWorkspaceMcpCredentials,
  sweepStaleWorkspaceMcpDirs,
  workspaceMcpArgs,
  workspaceMcpEnv,
  workspaceMcpGrantProblem,
} from "../src/lib/auth/google-workspace-mcp.js";
import { readRawConfig } from "../src/lib/config/save.js";
import { isMailboxSource, mailCoverage } from "../src/lib/inbox/mailboxes.js";
import type { SourceConfig } from "../src/lib/types.js";

export interface LaunchArgs {
  source?: string;
  email?: string;
  seed: boolean;
  dryRun: boolean;
}

export function parseLaunchArgs(argv: string[]): LaunchArgs {
  const args: LaunchArgs = { seed: true, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--source" || arg === "--email") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`gigradar google-workspace-mcp: ${arg} needs a value`);
      if (arg === "--source") args.source = value;
      else args.email = value;
    }
    else if (arg === "--no-seed") args.seed = false;
    else if (arg === "--dry-run") args.dryRun = true;
    else throw new Error(`gigradar google-workspace-mcp: unknown option ${arg}`);
  }
  return args;
}

/** The Gmail mailbox to share: the one named, or the only one configured. */
export function pickGmailMailbox(sources: readonly SourceConfig[], id?: string): SourceConfig {
  const gmail = sources.filter((s) => s.kind === "gmail-digest" && isMailboxSource(s));
  if (id) {
    const found = gmail.find((s) => s.id === id);
    if (!found) throw new Error(`gigradar google-workspace-mcp: no Gmail mailbox named "${id}" (have: ${gmail.map((s) => s.id).join(", ") || "none"}).`);
    return found;
  }
  if (gmail.length === 1) return gmail[0]!;
  throw new Error(
    gmail.length === 0
      ? "gigradar google-workspace-mcp: no Gmail mailbox is set up; add one under Settings > Gmail first."
      : `gigradar google-workspace-mcp: several Gmail mailboxes; pick one with --source (${gmail.map((s) => s.id).join(", ")}).`,
  );
}

const say = (line: string) => process.stderr.write(`${line}\n`);

async function main(): Promise<number> {
  const args = parseLaunchArgs(process.argv.slice(2));
  const raw = readRawConfig();
  const sources = (Array.isArray(raw.sources) ? raw.sources : []) as SourceConfig[];
  const source = pickGmailMailbox(sources, args.source);

  if (args.dryRun) {
    say(`uvx ${workspaceMcpArgs(source, { singleUser: args.seed }).join(" ")}`);
    say(`client: settings.${GMAIL_PROVIDER.clientIdSetting} / settings.${GMAIL_PROVIDER.clientSecretSetting} of "${source.id}" (env refs, not shown)`);
    return 0;
  }

  const client = resolveOAuthClientCredentials(source.id, GMAIL_PROVIDER);
  sweepStaleWorkspaceMcpDirs();
  let seeded: { dir: string; cleanup: () => void } | undefined;
  let email = args.email;
  if (args.seed) {
    let tokens: OAuthTokenSet | undefined;
    try {
      tokens = await loadTokenSet(GMAIL_PROVIDER, source.id, sessionBackendFrom(source));
    } catch {
      tokens = undefined;
    }
    email ??= mailCoverage([source]).mailboxes.find((m) => m.sourceId === source.id)?.address ?? undefined;
    const problem = workspaceMcpGrantProblem(source, tokens);
    if (problem) say(`gigradar google-workspace-mcp: not sharing the sign-in: ${problem}. The MCP will ask you to sign in itself.`);
    else if (!email) say("gigradar google-workspace-mcp: not sharing the sign-in: the mailbox address is unknown until its first read; pass --email.");
    else seeded = seedWorkspaceMcpCredentials(email, tokens!, client);
  }
  // However this process ends short of SIGKILL, the seeded dir goes with it; a SIGKILLed
  // launcher's dir is swept by the next start (sweepStaleWorkspaceMcpDirs above).
  if (seeded) process.on("exit", seeded.cleanup);

  const child = spawn("uvx", workspaceMcpArgs(source, { singleUser: !!seeded }), {
    stdio: "inherit",
    env: workspaceMcpEnv(process.env, client, { credentialsDir: seeded?.dir, email }),
  });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, forward);
  return new Promise((resolve) => {
    const done = (code: number) => {
      seeded?.cleanup();
      resolve(code);
    };
    child.on("error", (err) => {
      say(`gigradar google-workspace-mcp: could not start uvx (${err.message}). Install uv: https://docs.astral.sh/uv/`);
      done(1);
    });
    child.on("exit", (code) => done(code ?? 1));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      say(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
