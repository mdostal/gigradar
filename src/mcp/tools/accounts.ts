// Accounts registry tools (PANT-1941, #349): list_accounts and
// update_account. Both work on the raw config (readRawConfig()), never
// loadConfig(), and every result passes through redactSecrets(): an
// account's sign-in is a reference ("env:VAR_NAME" or "pantheon:<tag
// selector>") and is never resolved. Both answer short by default (#557):
// the whole registry with every platform descriptor runs past 100K
// characters.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { auditProfiles } from "../../lib/accounts/profile-audit.js";
import { importProfileSnapshot, ImportProfileInputSchema } from "../../lib/accounts/import-profile.js";
import { accountDetail, loadAccountsView, removeAccount, summarizeAccounts, upsertAccount } from "../../lib/accounts/registry.js";
import { importPlatformCapture, platformWatchHistory, platformWatchPlan, WatchAccountId, WatchImportInput, WatchPageInput } from "../../lib/accounts/platform-watch.js";
import { REVIEW_ACTION_STATUSES, setReviewActionStatus } from "../../lib/store/weekly-reviews.js";
import { AccountConfigSchema } from "../../lib/config/schema.js";
import { readRawConfig } from "../../lib/config/save.js";
import { READ_ONLY, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";
import { redactSecrets } from "./config.js";

export const ListAccountsInputSchema = {
  id: z.string().min(1).optional().describe("One account's entry, health signals, observed program states and platform descriptor."),
  detail: z.boolean().optional().describe("The whole registry: every entry, health signal, program state, offer and platform descriptor. Large."),
};

export async function listAccounts(input: { id?: string; detail?: boolean } = {}): Promise<unknown> {
  const view = await loadAccountsView(readRawConfig());
  if (input.id !== undefined) {
    const one = accountDetail(view, input.id);
    if (!one) throw new Error(`no account with id "${input.id}"`);
    return redactSecrets(one);
  }
  return redactSecrets(input.detail ? view : summarizeAccounts(view));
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

/** Only the entry written (or the id removed), never the whole list. */
export function updateAccount(input: z.infer<typeof UpdateAccountInputSchema>): unknown {
  if (input.account) {
    const result = upsertAccount(input.account);
    if (!result.ok) throw new Error(result.error);
    return redactSecrets({ ok: true, account: result.accounts.find((a) => a.id === input.account?.id) ?? input.account });
  }
  const id = input.removeId ?? "";
  const result = removeAccount(id);
  if (!result.ok) throw new Error(result.error);
  return { ok: true, id, removed: result.removed === true };
}

export function registerAccountTools(server: McpServer): void {
  server.registerTool("set_weekly_review_action_status", {
    title: "Set weekly review action status",
    description: "Update the local status of an account review suggestion.",
    inputSchema: { id: z.string().min(1), status: z.enum(REVIEW_ACTION_STATUSES) },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, status }) => runTool(() => setReviewActionStatus(id, status)));

  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description:
        "The accounts registry: every board, network and public profile the owner keeps an account on. By default one short row per account (id, platform, sign-in method, overall health), entries that failed validation, platforms a source or tracker reads but no account covers, and unverified: the catalogue addresses and origins of those accounts' platforms that were not seen live (allowed, but not checked). Pass id for that account's full entry (addresses, programs, linked sources and trackers, tenants), health signals (session, tracker sync, source scan, profile snapshot), observed program states and its platform descriptor (profile, program, notification, inbox, open-project and application pages, sign-in methods and identity providers, profile extractor). detail: true returns the whole registry with every platform descriptor, which is large. Never returns a resolved secret.",
      inputSchema: ListAccountsInputSchema,
      annotations: READ_ONLY,
    },
    (input) => runTool(() => listAccounts(input)),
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
    "audit_profiles",
    {
      title: "Audit account profiles",
      description: "Compare the latest capture of each account view against the owner's config, cited career history, and other platforms. Returns findings with both sources and proposed text with direct edit links where available. Applying any edit is a human step.",
      annotations: READ_ONLY,
    },
    () => runTool(auditProfiles),
  );

  server.registerTool(
    "get_platform_watch_plan",
    {
      title: "Get platform watch pages and browser extractor",
      description: "List known pages for an account. Pass a page kind and URL to get a script for that page, including a signed-in or public page you discovered. Evaluate it in your own browser and pass the returned items to import_platform_capture.",
      inputSchema: { accountId: WatchAccountId, page: WatchPageInput.optional() },
      annotations: READ_ONLY,
    },
    ({ accountId, page }) => runTool(() => platformWatchPlan(accountId, page)),
  );

  server.registerTool(
    "import_platform_capture",
    {
      title: "Import a dated platform page capture",
      description: "Record what changed on one navigation, program, notification, or changelog page. Give the extractor's items or saved HTML. Include the original takenAt to safely retry an import. A configured model can add advice. This tool never edits the platform.",
      inputSchema: WatchImportInput,
      annotations: WRITE_OPEN_WORLD,
    },
    (input) => runTool(() => importPlatformCapture(input)),
  );

  server.registerTool(
    "list_platform_captures",
    {
      title: "List dated platform changes and program states",
      description: "Read recent captures for an account, newest first, with changes, sources, and the latest observed program states.",
      inputSchema: { accountId: WatchAccountId, limit: z.number().int().min(1).max(100).default(20) },
      annotations: READ_ONLY,
    },
    ({ accountId, limit }) => runTool(() => platformWatchHistory(accountId, limit)),
  );

  server.registerTool(
    "update_account",
    {
      title: "Add, edit or remove an account",
      description:
        "Add an account, replace the account with the same id (send the whole entry; read it first with list_accounts and its id), or remove one with removeId. Returns only the entry written, or the id removed. Workday is one entry (platform workday) whose tenants lists every employer tenant host; add a tenant to that entry rather than creating another. signIn.credentialRef only accepts a reference, never a value: env:VAR_NAME, or a secrets-broker tag selector such as pantheon:provider=example-board,kind=password. Validated before anything is written. Records the owner's own accounts; it never edits a profile on the platform.",
      inputSchema: UpdateAccountInputSchema,
      annotations: WRITE_IDEMPOTENT,
    },
    (input) => runTool(() => updateAccount(input)),
  );
}
