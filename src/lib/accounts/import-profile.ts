import { parseHTML } from "linkedom";
import { z } from "zod";

import { fetchGoFractionalProfileViaMcp, openConnectedBoardMcpClient } from "../board-mcp/gofractional.js";
import { readRawConfig } from "../config/save.js";
import { fetchAndExtractLink } from "../profile-ingestion/extract.js";
import type { DbOption } from "../store/gigs.js";
import { latestProfileViews, recordProfileSnapshots } from "../store/profile-snapshots.js";
import { readProfile, selectorsForProfile } from "./profile-extractors.js";
import { diffProfileFields, ProfileCaptureSchema, ProfileUrlSchema, ProfileViewSchema, type ProfileSnapshot } from "./profile-snapshot.js";
import { parseAccounts } from "./registry.js";

export const ImportProfileInputSchema = z.strictObject({
  accountId: z.string().min(1),
  snapshot: ProfileCaptureSchema.optional(),
  html: z.string().min(1).max(5_000_000).optional(),
  fetchWebsite: z.literal(true).optional(),
  fetchMcp: z.literal(true).optional(),
  view: ProfileViewSchema.optional().describe("View to use when the capture has no explicit view."),
  url: ProfileUrlSchema.optional().describe("Page address for saved HTML and relative profile links."),
  takenAt: z.iso.datetime({ offset: true }).optional(),
}).refine(({ snapshot, html, fetchWebsite, fetchMcp }) => {
  const count = [snapshot, html, fetchWebsite, fetchMcp].filter((value) => value !== undefined).length;
  // Allow fetchMcp alone or paired with html/snapshot as a fallback when MCP is not connected.
  if (fetchMcp) return count >= 1 && count <= 2 && !fetchWebsite;
  return count === 1;
}, { message: "Provide exactly one of snapshot, html, fetchWebsite, or fetchMcp (with optional fallback)." });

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
  let mcpCapture: z.infer<typeof ProfileCaptureSchema> | undefined;

  if (args.fetchMcp) {
    const mcpClient = await openConnectedBoardMcpClient(account.platform, account.sourceIds?.[0] ?? account.platform, "local");
    if (mcpClient) {
      try {
        if (account.platform === "gofractional") {
          const fields = await fetchGoFractionalProfileViaMcp(mcpClient);
          mcpCapture = ProfileCaptureSchema.parse({
            ...(url ? { url } : {}),
            views: [{ ...fields, view: args.view ?? "public" }],
          });
        }
      } finally {
        await mcpClient.close();
      }
    } else if (!args.snapshot && !args.html) {
      throw new Error(`Board MCP is not connected for platform "${account.platform}". Connect it with OAuth or provide html/snapshot.`);
    }
  }

  if (args.fetchWebsite) {
    if (account.platform !== "website" || !account.profileUrl || args.url) {
      throw new Error("Website fetch requires a website account with a configured profileUrl.");
    }
    url = ProfileUrlSchema.parse(account.profileUrl);
    const result = await fetchAndExtractLink(url, "html");
    if ("warning" in result) throw new Error(result.warning);
    html = result.html;
  }

  const capture = mcpCapture ?? args.snapshot ?? ProfileCaptureSchema.parse(
    readProfile(parseHTML(html ?? "").document, url ?? "", selectorsForProfile(account.platform)),
  );
  const takenAt = new Date(args.takenAt ?? Date.now()).toISOString();
  const snapshots: ProfileSnapshot[] = capture.views.map(({ view, ...fields }) => {
    // Missing and empty lists have the same meaning in both input formats.
    for (const field of ["titles", "skills", "links", "completenessHints", "employment"] as const) {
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
