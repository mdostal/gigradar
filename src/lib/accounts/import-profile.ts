import { parseHTML } from "linkedom";
import { z } from "zod";

import { fetchGoFractionalProfileViaMcp, openConnectedBoardMcpClient } from "../board-mcp/gofractional.js";
import { readRawConfig } from "../config/save.js";
import { fetchAndExtractLink } from "../profile-ingestion/extract.js";
import type { DbOption } from "../store/gigs.js";
import { latestProfileViews, recordProfileSnapshots } from "../store/profile-snapshots.js";
import { readProfile, selectorsForProfile } from "./profile-extractors.js";
import {
  diffProfileFields,
  mergeProfileFields,
  ProfileCaptureSchema,
  ProfileUrlSchema,
  ProfileViewSchema,
  type ProfileFields,
  type ProfileSnapshot,
  type ProfileView,
} from "./profile-snapshot.js";
import { readHimalayas, overview } from "./himalayas.js";
import { parseAccounts } from "./registry.js";

export class ProfileLayoutChangedError extends Error {
  readonly code = "LAYOUT_CHANGED" as const;
  readonly platform: string;
  readonly url?: string;

  constructor(platform: string, url?: string) {
    const where = url ? ` (${url})` : "";
    super(`Profile layout changed for ${platform}${where}: the page rendered content, but no usable profile fields were extracted.`);
    this.name = "ProfileLayoutChangedError";
    this.platform = platform;
    this.url = url;
  }
}

/** True when parsed HTML clearly rendered a real page (not an empty shell or sign-in wall). */
export function looksLikeRenderedPage(document: Document): boolean {
  const roots = [document.body, document.documentElement, document].filter(Boolean) as ParentNode[];
  const rawText = roots.map((r) => (r as { textContent?: string | null }).textContent ?? "").join(" ");
  const fallbackText = rawText.trim()
    ? rawText
    : Array.from(document.querySelectorAll("main, section, article, h1, h2, p, div, form, label"))
      .map((el) => el.textContent ?? "")
      .join(" ");
  const text = fallbackText.replace(/\s+/g, " ").trim();
  const hasStructure = Boolean(document.querySelector("main, section, article, h1, h2, form, input, textarea"));
  return text.length >= 60 || (hasStructure && text.length >= 20);
}

const ProfilePageInputSchema = z.strictObject({
  html: z.string().min(1).max(5_000_000),
  url: ProfileUrlSchema.optional(),
});

export const ImportProfileInputSchema = z.strictObject({
  accountId: z.string().min(1),
  snapshot: ProfileCaptureSchema.optional(),
  html: z.string().min(1).max(5_000_000).optional(),
  pages: z.array(ProfilePageInputSchema).min(1).max(20).optional()
    .describe("Multiple profile tabs or detail pages whose extracted fields merge into one snapshot."),
  fetchWebsite: z.literal(true).optional(),
  fetchMcp: z.literal(true).optional(),
  merge: z.boolean().optional().describe("When true, merge extracted fields into the latest stored snapshot for the same view."),
  view: ProfileViewSchema.optional().describe("View to use when the capture has no explicit view."),
  url: ProfileUrlSchema.optional().describe("Page address for saved HTML and relative profile links."),
  takenAt: z.iso.datetime({ offset: true }).optional(),
}).refine(({ snapshot, html, pages, fetchWebsite, fetchMcp }) => {
  const count = [snapshot, html, pages, fetchWebsite, fetchMcp].filter((value) => value !== undefined).length;
  // Allow fetchMcp alone or paired with html/pages/snapshot as a fallback when MCP is not connected.
  if (fetchMcp) return count >= 1 && count <= 2 && !fetchWebsite;
  return count === 1;
}, { message: "Provide exactly one of snapshot, html, pages, fetchWebsite, or fetchMcp (with optional fallback)." });

function pruneEmptyFields(fields: ProfileFields): ProfileFields {
  const copy: ProfileFields = { ...fields };
  for (const field of ["titles", "skills", "links", "completenessHints", "employment"] as const) {
    if (!copy[field]?.length) delete copy[field];
  }
  return copy;
}

function hasUsableField(fields: ProfileFields): boolean {
  return Object.values(fields).some((value) => value !== undefined);
}

export async function importProfileSnapshot(
  input: z.input<typeof ImportProfileInputSchema>,
  opts: DbOption & { raw?: Record<string, unknown> } = {},
) {
  const args = ImportProfileInputSchema.parse(input);
  const accounts = parseAccounts(opts.raw ?? readRawConfig()).accounts;
  const account = accounts.find(({ id }) => id === args.accountId);
  if (!account) throw new Error("Profile import requires a configured account id.");

  let html = args.html;
  let url = args.url ?? args.snapshot?.url ?? args.pages?.[0]?.url ?? account.profileUrl;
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
    } else if (!args.snapshot && !args.html && !args.pages) {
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

  const takenAt = new Date(args.takenAt ?? Date.now()).toISOString();
  const selectors = selectorsForProfile(account.platform);
  const existingByView = args.merge
    ? new Map(latestProfileViews(account.id, account.platform, opts).map((snap) => [snap.view, snap]))
    : new Map<ProfileView, ProfileSnapshot>();

  let snapshots: ProfileSnapshot[];

  if (account.platform === "himalayas" && (args.pages || html)) {
    const himalayas = readHimalayas(args.pages ?? [{ url, html: html! }]);
    snapshots = [{ accountId: account.id, platform: account.platform, takenAt, view: "preview",
      url: overview, fields: { himalayas } }];
  } else if (args.pages && !mcpCapture) {
    const mergedByView = new Map<ProfileView, { url?: string; fields: ProfileFields }>();
    let anyRendered = false;
    for (const page of args.pages) {
      const pageUrl = page.url ?? url ?? "";
      const { document } = parseHTML(page.html);
      if (looksLikeRenderedPage(document)) anyRendered = true;
      const capture = ProfileCaptureSchema.parse(readProfile(document, pageUrl, selectors));
      for (const { view, ...rawFields } of capture.views) {
        const cleaned = pruneEmptyFields(rawFields);
        if (!hasUsableField(cleaned)) continue;
        const resolvedView = view ?? args.view ?? "public";
        const prev = mergedByView.get(resolvedView);
        mergedByView.set(resolvedView, {
          url: prev?.url ?? (page.url ?? url),
          fields: prev ? mergeProfileFields(prev.fields, cleaned) : cleaned,
        });
      }
    }
    if (mergedByView.size === 0) {
      if (anyRendered) throw new ProfileLayoutChangedError(account.platform, url);
      throw new Error("No profile fields were found. Check that the saved page shows the profile.");
    }
    snapshots = Array.from(mergedByView.entries()).map(([view, entry]) => {
      const existing = existingByView.get(view);
      const fields = existing ? mergeProfileFields(existing.fields, entry.fields) : entry.fields;
      return { accountId: account.id, platform: account.platform, takenAt, view, url: entry.url, fields };
    });
  } else {
    let rendered = false;
    const capture = mcpCapture ?? args.snapshot ?? (() => {
      const { document } = parseHTML(html ?? "");
      rendered = looksLikeRenderedPage(document);
      return ProfileCaptureSchema.parse(readProfile(document, url ?? "", selectors));
    })();
    snapshots = capture.views.map(({ view, ...rawFields }) => {
      const cleaned = pruneEmptyFields(rawFields);
      if (!hasUsableField(cleaned)) {
        if (rendered) throw new ProfileLayoutChangedError(account.platform, url);
        throw new Error("No profile fields were found. Check that the saved page shows the profile.");
      }
      const resolvedView = html && capture.views.length === 1 && account.platform === "gofractional" && args.view === "client"
        ? "client" : view ?? args.view ?? "public";
      const existing = existingByView.get(resolvedView);
      const fields = existing ? mergeProfileFields(existing.fields, cleaned) : cleaned;
      return { accountId: account.id, platform: account.platform, takenAt, view: resolvedView, url, fields };
    });
    if (new Set(snapshots.map(({ view }) => view)).size !== snapshots.length) {
      throw new Error("A capture must contain at most one snapshot per profile view.");
    }
  }

  const imported = recordProfileSnapshots(snapshots, opts);
  const latestViews = latestProfileViews(account.id, account.platform, opts);
  const viewDifferences = latestViews.flatMap((left, index) => latestViews.slice(index + 1).flatMap((right) => {
    const changes = diffProfileFields(left.fields, right.fields);
    return changes.length ? [{ fromView: left.view, toView: right.view, changes }] : [];
  }));
  return { imported, latestViews, viewDifferences };
}
