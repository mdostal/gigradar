// Where this install's dashboard is, for TypeScript callers (PANT-4783).
//
// The system picks the dashboard's port, so nothing may assume one. The lookup
// itself is plain JavaScript in server/address.mjs, because scripts and the
// packaged app's server use it without a TypeScript runtime.
import { dashboardAddress, ownEntry, type DashboardAddress } from "../../server/address.mjs";

export type { DashboardAddress };

/** The running dashboard, or null when none of this install is running. */
export function runningDashboard(): DashboardAddress | null {
  return dashboardAddress(process.env);
}

/** Who this install is in the list of running apps, or null when it is not on it. */
export function ownApp(): { id: string; name: string; version: string | null } | null {
  return ownEntry(process.env);
}

/**
 * The address to put in front of a page's path in a link the owner opens:
 * what the caller asked for, else the running dashboard's own address, else
 * undefined. A made-up address would be a dead link, so callers then give the
 * path alone.
 */
export function dashboardBaseUrl(asked?: string | null): string | undefined {
  return (asked?.trim() || runningDashboard()?.url)?.replace(/\/+$/, "");
}

/**
 * The same for a link that is kept, in a calendar entry or an email: only an
 * address that still works after a restart, so never the direct one, whose
 * port changes.
 */
export function lastingBaseUrl(asked?: string | null): string | undefined {
  const running = runningDashboard();
  return (asked?.trim() || (running?.named ? running.url : undefined))?.replace(/\/+$/, "");
}
