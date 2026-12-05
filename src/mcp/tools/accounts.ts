// Accounts registry tools (PANT-1941, #349): list_accounts and
// update_account. Both work on the raw config (readRawConfig()), never
// loadConfig(), and every result passes through redactSecrets(): an
// account's sign-in is a reference ("env:VAR_NAME") and is never resolved.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { importProfileSnapshot, ImportProfileInputSchema } from "../../lib/accounts/import-profile.js";
import { loadAccountsView, removeAccount, upsertAccount } from "../../lib/accounts/registry.js";
import { AccountConfigSchema } from "../../lib/config/schema.js";
import { readRawConfig } from "../../lib/config/save.js";
import { READ_ONLY, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";
import { redactSecrets } from "./config.js";

export async function listAccounts(): Promise<unknown> {
  return redactSecrets(await loadAccountsView(readRawConfig()));
}

export const UpdateAccountInputSchema = z
  .object({
    account: AccountConfigSchema.optional().describe("The whole entry to add, or to replace the entry with the same id."),
    removeId: z.string().min(1).optional().describe("Remove the entry with this id instead."),
  })
  .strict()
  .refine((input) => (input.account === undefined) !== (input.removeId === undefined), {
    message: "pass exactly one of account or removeId",
  });

export function updateAccount(input: z.infer<typeof UpdateAccountInputSchema>): unknown {
  const result = input.account ? upsertAccount(input.account) : removeAccount(input.removeId ?? "");
  if (!result.ok) throw new Error(result.error);
  return redactSecrets(result);
}

export function registerAccountTools(server: McpServer): void {
  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description:
        "The accounts registry: every board, network and public profile the owner keeps an account on (platform, profile and edit addresses, programs joined, linked sources and trackers, sign-in method as a reference only), health per account (session, last tracker sync, last source scan, last profile snapshot), offers for platforms a source or tracker reads but no account covers, and the platform descriptors (profile, program and notification pages). Never returns a resolved secret.",
      annotations: READ_ONLY,
    },
    () => runTool(listAccounts),
  );

  server.registerTool(
    "import_profile_snapshot",
    {
      title: "Import a profile snapshot",
      description: "Store a dated capture of a configured account profile. Accepts the JSON returned by the platform extractor, saved HTML, or fetchWebsite for a configured website account. Returns changes from each view's previous snapshot and differences between the latest views.",
      inputSchema: ImportProfileInputSchema,
      annotations: WRITE_OPEN_WORLD,
    },
    (input) => runTool(() => importProfileSnapshot(input)),
  );

  server.registerTool(
    "update_account",
    {
      title: "Add, edit or remove an account",
      description:
        "Add an account, replace the account with the same id (send the whole entry; read list_accounts first), or remove one with removeId. signIn.credentialRef only accepts an env:VAR_NAME reference, never a value. Validated before anything is written. Records the owner's own accounts; it never edits a profile on the platform.",
      inputSchema: UpdateAccountInputSchema,
      annotations: WRITE_IDEMPOTENT,
    },
    (input) => runTool(() => updateAccount(input)),
  );
}
