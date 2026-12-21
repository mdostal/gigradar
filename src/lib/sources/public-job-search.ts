import { z } from "zod";
import { withBoardMcpClient } from "../board-mcp/client.js";
import { publicSearchArgs } from "../board-mcp/search-filters.js";
import { sanitizeOptionalBoardText } from "../board-mcp/untrusted.js";
import { jobBoardListing } from "../store/listing-identity.js";
import type { Gig, SourceConfig } from "../types.js";
import { PartialSourceFetchError } from "./source.js";

function listingGig(board: "dice" | "himalayas", href: string, title: string, company?: unknown): Gig | undefined {
  const listing = jobBoardListing(href);
  const name = sanitizeOptionalBoardText(title, 500);
  if (listing?.board !== board || !name) return;
  return {
    sourceId: board, externalId: listing.id, url: listing.url, title: name,
    company: sanitizeOptionalBoardText(company, 500),
    raw: { board, jobId: listing.id },
  };
}

const dicePage = z.object({
  data: z.array(z.unknown()).max(100),
  metadata: z.object({ totalPages: z.number().optional(), pageCount: z.number().optional() }).optional(),
});
const diceJob = z.object({
  detailsPageUrl: z.string(), title: z.string(), companyName: z.string().nullish(),
  summary: z.string().nullish(), isRemote: z.boolean().nullish(), postedDate: z.string().nullish(),
});

function readDice(value: unknown, page: number) {
  const { data, metadata } = dicePage.parse(value);
  const gigs: Gig[] = [];
  for (const row of data) {
    const job = diceJob.safeParse(row);
    if (!job.success) continue;
    const { detailsPageUrl, title, companyName, summary, isRemote, postedDate } = job.data;
    const gig = listingGig("dice", detailsPageUrl, title, companyName);
    if (!gig) continue;
    gig.description = sanitizeOptionalBoardText(summary);
    if (isRemote != null) gig.remote = isRemote;
    if (postedDate && Number.isFinite(Date.parse(postedDate))) gig.postedAt = new Date(postedDate).toISOString();
    gigs.push(gig);
  }
  if (data.length && !gigs.length) throw new Error("Unsupported Dice listings");
  return { gigs, more: page < (metadata?.totalPages ?? metadata?.pageCount ?? Infinity) };
}

// Himalayas returns a single Markdown text block, including unrelated company links.
function readHimalayas(value: unknown, seen: number) {
  const body = z.string().parse(value);
  if (/^(No jobs found|Found 0 jobs)\b/i.test(body)) return { gigs: [], more: false };
  const total = body.match(/^Found (\d+) jobs?\b/i);
  const gigs: Gig[] = [];
  const cards = body.split(/^🚀\s+\*\*/mu).slice(1);
  for (const card of cards) {
    const title = card.match(/^(.+?)\*\*/)?.[1];
    const company = card.match(/^🏢 (.+)$/mu)?.[1];
    const link = card.match(/^🔗 \*\*Apply on Himalayas:\*\* (https:\/\/\S+)/mu)?.[1];
    if (!title || !link) continue;
    const gig = listingGig("himalayas", link, title, company);
    if (gig) gigs.push({ ...gig, remote: true, visibleBrowserOnly: true });
  }
  if (!gigs.length) throw new Error("Unsupported Himalayas listings");
  return { gigs, more: !total || seen + cards.length < Number(total[1]) };
}

const options = z.object({ pages: z.number().int().min(1).max(5).default(1) });

/** undefined delegates to the existing browser/feed. An empty result is conclusive. */
export async function publicJobSearch(config: SourceConfig): Promise<Gig[] | undefined> {
  const { id, settings } = config;
  if (id !== "dice" && id !== "himalayas") return;
  if (!config.enabled) return [];
  const opts = options.safeParse(settings?.publicMcp);
  if (!opts.success) return;
  const filters = publicSearchArgs[id].safeParse(settings?.publicMcp);
  if (!filters.success) return;
  const jobs = new Map<string, Gig>();
  try {
    return await withBoardMcpClient({ platformId: id }, async client => {
      for (let page = 1; page <= opts.data.pages; page++) {
        const args = { ...filters.data, [id === "dice" ? "page_number" : "page"]: page };
        const { data } = await client.callReadTool("search_jobs", args);
        if (data.isError) throw new Error("Unsupported search");
        const result = id === "dice" ? readDice(data.parsed, page) : readHimalayas(data.parsed, jobs.size);
        const before = jobs.size;
        for (const gig of result.gigs) if (!jobs.has(gig.externalId)) jobs.set(gig.externalId, gig);
        if (!result.more || jobs.size === before) break;
      }
      return [...jobs.values()];
    });
  } catch {
    if (jobs.size) throw new PartialSourceFetchError("Public search interrupted", [...jobs.values()]);
    return undefined;
  }
}
