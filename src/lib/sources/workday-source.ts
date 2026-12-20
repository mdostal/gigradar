// A Workday career site configured by its tenant host and site id (#563):
// `{ kind: "workday", settings: { host, site } }`. No tenant is named in core.
// The scan reads the site's public job list JSON (workday-cxs.ts). When the
// tenant refuses it or answers with a verification page, the scan reports
// the board as needing a browser (a VerificationChallengeError, never an
// empty board), and the rows a signed-in or visible browser reads from the
// list page come in through the snapshot import (`import_source_snapshot`,
// `npm run sources:import`) with this source's page extractor.
import { z } from "zod";
import type { Gig, SourceConfig } from "../types.js";
import { pageExtractor } from "./page-extractor.js";
import type { Source } from "./source.js";
import { fetchWorkdayOpenings, PostingSchema, toGig, workdayBoardFromUrl, workdayListUrl, type WorkdayBoard, type WorkdayPosting } from "./workday-cxs.js";

const MODULE_PREFIX = "gigradar workday-source";
const TENANT_HOST = /^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/;
const SHARED_HOST = /^wd\d+\.myworkdaysite\.com$/;
const ID = /^[\w-]+$/;
/** More rows than a Workday list can show; anything past it is not a list page. */
const MAX_ROWS = 5000;

const SettingsSchema = z.object({
  /** `acme.wd5.myworkdayjobs.com`, or the shared `wd5.myworkdaysite.com` (which then needs `tenant`). */
  host: z.string().transform((host) => host.trim().toLowerCase()).refine((host) => TENANT_HOST.test(host) || SHARED_HOST.test(host), {
    message: "host must be a Workday career host, such as <tenant>.wd5.myworkdayjobs.com or wd5.myworkdaysite.com",
  }),
  /** The site id in the career page's address (`/en-US/<site>`). */
  site: z.string().regex(ID, "site must be the site id from the career page's address"),
  /** The tenant id, when it is not the host's first label (always so on myworkdaysite.com). */
  tenant: z.string().regex(ID, "tenant must be the tenant id from the career page's address").optional(),
  /** The site's own search box. */
  searchText: z.string().optional(),
  /** The site's own filters (facet name to Workday ids), as its address carries them. */
  appliedFacets: z.record(z.string(), z.array(z.string().regex(/^[0-9a-f]{32}$/i))).optional(),
}).refine((settings) => !SHARED_HOST.test(settings.host) || settings.tenant !== undefined, {
  message: "a wdN.myworkdaysite.com host needs settings.tenant",
  path: ["tenant"],
});

/** Why a `kind: "workday"` source's settings cannot name a board, or undefined when they can. */
export function workdaySettingsProblem(settings: unknown): string | undefined {
  const parsed = SettingsSchema.safeParse(settings ?? {});
  return parsed.success ? undefined : parsed.error.issues.map((issue) => `settings.${issue.path.join(".")}: ${issue.message}`).join("; ");
}

/** The board a `kind: "workday"` source's settings name. Throws a message naming the bad setting. */
export function workdayBoardFromSettings(cfg: Pick<SourceConfig, "id" | "settings">): WorkdayBoard {
  const parsed = SettingsSchema.safeParse(cfg.settings ?? {});
  if (!parsed.success) {
    throw new Error(`${MODULE_PREFIX}: source "${cfg.id}" ${workdaySettingsProblem(cfg.settings)}.`);
  }
  const { host, site, tenant, searchText, appliedFacets } = parsed.data;
  const url = SHARED_HOST.test(host) ? `https://${host}/recruiting/${tenant}/${site}` : `https://${host}/${site}`;
  const board = workdayBoardFromUrl(url)!;
  return { ...board, ...(tenant && { tenant }), searchText: searchText ?? "", appliedFacets: appliedFacets ?? {} };
}

/**
 * Reads the openings on a Workday list page, live in a browser or from a
 * saved copy. Standalone: it is serialized into the page. Each row has the
 * endpoint's own field names, so a browser may also hand over the JSON the
 * page itself loaded. The data-automation-id names are Workday's; they were
 * not checked against a live page when this was written.
 */
function extractWorkdayListRows(doc: Document): WorkdayPosting[] {
  const field = (row: Element, id: string): string | undefined => {
    const node = row.querySelector(`[data-automation-id="${id}"]`);
    const text = (node?.querySelector("dd") ?? node)?.textContent?.replace(/\s+/g, " ").trim();
    return text || undefined;
  };
  const rows: WorkdayPosting[] = [];
  for (const link of Array.from(doc.querySelectorAll('a[data-automation-id="jobTitle"]'))) {
    const href = link.getAttribute("href") ?? "";
    const at = href.indexOf("/job/");
    const row = link.closest("li") ?? link.parentElement ?? link;
    rows.push({
      title: link.textContent?.replace(/\s+/g, " ").trim() || undefined,
      externalPath: at >= 0 ? href.slice(at).split(/[?#]/)[0] : undefined,
      locationsText: field(row, "locations"),
      postedOn: field(row, "postedOn"),
      remoteType: field(row, "remoteType"),
      timeType: field(row, "time"),
    });
  }
  return rows;
}

const ListingsSchema = z.union([
  z.array(z.unknown()).max(MAX_ROWS),
  // The endpoint's own answer, read by the signed-in page.
  z.object({ jobPostings: z.array(z.unknown()).max(MAX_ROWS) }).transform((page) => page.jobPostings),
]);

/** Untrusted rows from a browser or a saved page as gigs. A row that is not an opening with a title and a page is skipped. */
export function normalizeWorkdayRows(sourceId: string, board: WorkdayBoard, listings: unknown, now: number = Date.now()): Gig[] {
  return ListingsSchema.parse(listings).flatMap((row) => {
    const posting = PostingSchema.safeParse(row);
    return posting.success ? toGig(sourceId, board, posting.data, now) ?? [] : [];
  });
}

/** The Source a `kind: "workday"` config entry scans with. Throws when its settings name no board. */
export function workdaySourceFor(cfg: SourceConfig): Pick<Source, "id" | "label" | "auth" | "fetch" | "fetchWithCoverage" | "pageExtractor"> {
  const board = workdayBoardFromSettings(cfg);
  const fetchWithCoverage = async () => ({ gigs: await fetchWorkdayOpenings(cfg.id, board), complete: true });
  return {
    id: cfg.id,
    label: `Workday: ${board.tenant}/${board.site}`,
    auth: "none",
    fetchWithCoverage,
    fetch: async () => (await fetchWithCoverage()).gigs,
    pageExtractor: {
      ...pageExtractor(extractWorkdayListRows),
      pageUrls: [workdayListUrl(board)],
      allowedOrigins: [board.origin],
      normalize: (listings) => normalizeWorkdayRows(cfg.id, board, listings),
    },
  };
}
