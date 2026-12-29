// ATS candidate accounts (PANT-1962, #365). An applicant tracking system
// keeps one candidate account per person (MyGreenhouse) or one per employer
// tenant (Workday). The accounts list records which of these the owner has;
// Workday is one entry whose `tenants` lists every employer tenant (#557);
// this module says which portal a job or application address belongs to and
// whether an account for it is on file. Plain data, no fs, no network.
import type { AccountConfig } from "../types.js";

/** Platform id of the MyGreenhouse candidate account (one account covers every Greenhouse employer). */
export const MYGREENHOUSE_PLATFORM = "mygreenhouse";
/** Platform id of Workday candidate accounts: one registry entry, its `tenants` listing each employer tenant. */
export const WORKDAY_PLATFORM = "workday";

export interface AtsPortal {
  /** Platform id, as an account's `platform` field names it. */
  platform: string;
  label: string;
  /** The employer tenant the address belongs to (Workday), as a host name. */
  tenant?: string;
}

const GREENHOUSE_HOSTS = /^(?:job-)?boards(?:\.eu)?\.greenhouse\.io$|^my\.greenhouse\.io$/i;
const WORKDAY_HOST = /^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/i;

/** A Workday tenant host ("acme.wd5.myworkdayjobs.com"), lower case. Anything else is not a tenant. */
export const WORKDAY_TENANT_PATTERN = /^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/;

/** The ATS candidate portal an address belongs to, if any. */
export function atsPortalForUrl(value: string): AtsPortal | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (GREENHOUSE_HOSTS.test(host) || url.searchParams.has("gh_jid")) return { platform: MYGREENHOUSE_PLATFORM, label: "MyGreenhouse" };
  if (WORKDAY_HOST.test(host)) return { platform: WORKDAY_PLATFORM, label: "Workday", tenant: host };
  return undefined;
}

/**
 * The account on the accounts list that covers an ATS portal: the one for
 * its platform and, for a per-tenant ATS, one that lists the tenant.
 */
export function atsAccountFor(portal: AtsPortal, accounts: readonly AccountConfig[] | undefined): AccountConfig | undefined {
  return (accounts ?? []).find((account) =>
    account.platform === portal.platform &&
    (portal.tenant === undefined || (account.tenants ?? []).some((tenant) => tenant.toLowerCase() === portal.tenant)),
  );
}

/**
 * What an apply run says when the form offered to sign in to the ATS so it
 * could reuse a saved candidate profile. Names the account by id only.
 */
export function profileReuseNotice(reuse: { portal: string; detail?: string }, url: string, accounts: readonly AccountConfig[] | undefined): string {
  const found = atsPortalForUrl(url);
  const portal: AtsPortal = found?.platform === reuse.portal ? found : { platform: reuse.portal, label: reuse.portal };
  const account = atsAccountFor(portal, accounts);
  const where = portal.tenant ? `${portal.label} (${portal.tenant})` : portal.label;
  const offer = `${where} offered to reuse a saved candidate profile if you sign in${reuse.detail ? ` (${reuse.detail})` : ""}`;
  return account
    ? `${offer}; account "${account.id}" on your accounts list covers it, so signing in there next time saves retyping.`
    : `${offer}; no ${where} account is on your accounts list. Add one if you have it.`;
}
