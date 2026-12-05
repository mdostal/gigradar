import { parseHTML } from "linkedom";
import { z } from "zod";

import { readRawConfig } from "../config/save.js";
import { fetchAndExtractLink } from "../profile-ingestion/extract.js";
import type { DbOption } from "../store/gigs.js";
import { latestProfileViews, recordProfileSnapshots } from "../store/profile-snapshots.js";
import { PROFILE_SELECTORS, readProfile, WEBSITE_SELECTORS } from "./profile-extractors.js";
import { diffProfileFields, ProfileCaptureSchema, ProfileUrlSchema, ProfileViewSchema, type ProfileSnapshot } from "./profile-snapshot.js";
import { parseAccounts } from "./registry.js";

export const ImportProfileInputSchema = z.strictObject({
  accountId: z.string().min(1),
  snapshot: ProfileCaptureSchema.optional(),
  html: z.string().min(1).max(5_000_000).optional(),
  fetchWebsite: z.literal(true).optional(),
  view: ProfileViewSchema.optional().describe("View to use when the capture has no explicit view."),
  url: ProfileUrlSchema.optional().describe("Page address for saved HTML and relative profile links."),
  takenAt: z.iso.datetime({ offset: true }).optional(),
}).refine(({ snapshot, html, fetchWebsite }) =>
  [snapshot, html, fetchWebsite].filter((value) => value !== undefined).length === 1,
{ message: "Provide exactly one of snapshot, html, or fetchWebsite." });

export async function importProfileSnapshot(
  input: z.input<typeof ImportProfileInputSchema>,
  opts: DbOption & { raw?: Record<string, unknown> } = {},
) {
  const args = ImportProfileInputSchema.parse(input);
  const accounts = parseAccounts(opts.raw ?? readRawConfig()).accounts;
  const account = accounts.find(({ id }) => id === args.accountId);
  if (!account) throw new Error("Profile import requires a configured account id.");

  let html = args.html;
  let url = args.url ?? args.snapshot?.url ?? account.profileUrl;
  if (args.fetchWebsite) {
    if (account.platform !== "website" || !account.profileUrl || args.url) {
      throw new Error("Website fetch requires a website account with a configured profileUrl.");
    }
    url = ProfileUrlSchema.parse(account.profileUrl);
    const result = await fetchAndExtractLink(url, "html");
    if (!result.html) throw new Error(result.warning ?? "The website returned no HTML.");
    html = result.html;
  }

  const selectors = account.platform === "website" ? WEBSITE_SELECTORS : PROFILE_SELECTORS[account.platform];
  const capture = args.snapshot ?? ProfileCaptureSchema.parse(
    readProfile(parseHTML(html ?? "").document, url ?? "", selectors ?? {}),
  );
  const takenAt = new Date(args.takenAt ?? Date.now()).toISOString();
  const snapshots: ProfileSnapshot[] = capture.views.map(({ view, ...fields }) => {
    // Missing and empty lists have the same meaning in both input formats.
    for (const field of ["titles", "skills", "links", "completenessHints"] as const) {
      if (!fields[field]?.length) delete fields[field];
    }
    if (!Object.values(fields).some((value) => value !== undefined)) {
      throw new Error("No profile fields were found. Check that the saved page shows the profile.");
    }
    return { accountId: account.id, platform: account.platform, takenAt, view: view ?? args.view ?? "public", url, fields };
  });
  if (new Set(snapshots.map(({ view }) => view)).size !== snapshots.length) {
    throw new Error("A capture must contain at most one snapshot per profile view.");
  }

  const imported = recordProfileSnapshots(snapshots, opts);
  const latestViews = latestProfileViews(account.id, account.platform, opts);
  const viewDifferences = latestViews.flatMap((left, index) => latestViews.slice(index + 1).flatMap((right) => {
    const changes = diffProfileFields(left.fields, right.fields);
    return changes.length ? [{ fromView: left.view, toView: right.view, changes }] : [];
  }));
  return { imported, latestViews, viewDifferences };
}
