"use server";

// Accounts registry (PANT-1941): the Server Actions behind /config/accounts
// and the sources editor's "create an account entry" offer. They write the
// RAW config through upsertAccount()/removeAccount() (saveConfig() under
// the hood), and return only raw account entries: a sign-in reference stays
// an "env:VAR_NAME" string and nothing is ever resolved here.
import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { removeAccount, upsertAccount } from "@/lib/accounts/registry";
import type { AccountConfig } from "@/lib/types";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

function refresh(): void {
  revalidatePath("/");
}

/** Adds an account, or replaces the one with the same id. */
export async function saveAccountAction(account: AccountConfig): Promise<ActionResult<AccountConfig[]>> {
  enterProfile(await renderedProfile());
  const result = upsertAccount(account);
  if (!result.ok) return actionErr(new Error(`gigradar accounts: ${result.error}`));
  refresh();
  return actionOk(result.accounts);
}

/** Removes the account with `id`; removing one that is not there changes nothing. */
export async function removeAccountAction(id: string): Promise<ActionResult<AccountConfig[]>> {
  enterProfile(await renderedProfile());
  const result = removeAccount(id);
  if (!result.ok) return actionErr(new Error(`gigradar accounts: ${result.error}`));
  if (result.removed) refresh();
  return actionOk(result.accounts);
}
