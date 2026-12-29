// The owner-tab adapter (PANT-3982): the owner opened a local employer's
// careers page in their own browser and hands its HTML over. gigradar makes
// no request. Openings with their own listing URL run through the normal
// gate, tier and store steps as `local-openings` gigs; everything else lands
// on the "check this" list.
import { parseHTML } from "linkedom";
import { runRadar } from "../apply/runner.js";
import type { LlmCredential } from "../config/env-store.js";
import { isVerificationChallengeContent } from "../sources/verification-challenge.js";
import type { RecordScanOptions } from "../store/index.js";
import { recordLocalLeads } from "../store/local-leads.js";
import type { Config, SourceConfig } from "../types.js";
import { localAdapter } from "./adapters.js";
import { isLocalCategory } from "./how-to-apply.js";
import { leadKey, LOCAL_OPENINGS_SOURCE_ID, parseLocalJobPage } from "./job-posting.js";

export interface OwnerTabPage {
  /** The page's address as the owner's browser showed it. */
  url: string;
  html: string;
  category?: string;
  askFor?: string;
}

export interface OwnerTabResult {
  /** Openings with a listing page of their own, before the gate. */
  found: number;
  /** Openings that passed the gate. */
  passed: number;
  newlyInsertedKeys: string[];
  /** Leads added to, or seen again on, the "check this" list. */
  checkThis: { added: number; seenAgain: number; reasons: string[] };
}

export async function importOwnerTabPage(
  config: Config,
  page: OwnerTabPage,
  storeOpts: RecordScanOptions = {},
  credential?: LlmCredential,
  now = new Date(),
): Promise<OwnerTabResult> {
  let url: URL;
  try {
    url = new URL(page.url);
  } catch {
    throw new Error("url must be the page's full http(s) address");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("url must be the page's full http(s) address");
  const { document } = parseHTML(page.html);
  if (isVerificationChallengeContent(`${document.title}\n${document.body?.textContent?.slice(0, 2000) ?? ""}`)) {
    throw new Error("The page is a verification challenge. Hand over the page that shows the openings.");
  }
  const adapter = localAdapter("owner-tab");
  const category = isLocalCategory(page.category) ? page.category : null;
  const day = now.toISOString().slice(0, 10);
  const parsed = parseLocalJobPage(page.html, url.href, {
    category,
    askFor: page.askFor?.trim() || null,
    adapter: adapter.id,
    terms: `the owner opened ${url.href} in their own tab and handed it over on ${day}; gigradar made no request`,
    now,
  });
  if (!parsed.openings.length && !parsed.leads.length) {
    parsed.leads.push({
      key: leadKey(url.href, "no-posting-data"),
      title: `Careers page at ${url.host}`,
      company: null,
      pageUrl: url.href,
      reason: "The page publishes no job posting data gigradar can read. Check it for openings by hand.",
      adapter: adapter.id,
      category,
      address: null,
    });
  }
  const leadCounts = parsed.leads.length ? recordLocalLeads(parsed.leads, { ...(storeOpts.db && { db: storeOpts.db }) }) : { added: 0, seenAgain: 0 };
  const checkThis = { ...leadCounts, reasons: parsed.leads.map((lead) => `${lead.title}: ${lead.reason}`) };
  if (!parsed.openings.length) return { found: 0, passed: 0, newlyInsertedKeys: [], checkThis };

  const configured = config.sources.find((s) => s.id === LOCAL_OPENINGS_SOURCE_ID);
  const source: SourceConfig = { ...(configured ?? { id: LOCAL_OPENINGS_SOURCE_ID, settings: {} }), enabled: true };
  const { results, passed, newlyInsertedKeys } = await runRadar(
    { ...config, sources: [source] },
    storeOpts,
    { snapshot: parsed.openings, inboxSources: [], credential, fullConfig: config },
  );
  return { found: results.length, passed: passed.length, newlyInsertedKeys, checkThis };
}
