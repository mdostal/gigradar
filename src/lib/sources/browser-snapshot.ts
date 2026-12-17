import { BrowserAttachError, withBrowserSession } from "../auth/browser-session.js";
import { cdpUrlFrom } from "../trackers/extract.js";
import type { Gig, Profile, SourceConfig } from "../types.js";
import type { LlmCredential } from "../config/env-store.js";
import { boardSearchUrls } from "./job-boards.js";
import type { Source } from "./source.js";
import { VerificationChallengeError } from "./verification-challenge.js";

/**
 * The provider's normal fetch is still available if the attached profile cannot read the listings.
 * The browser reads the source's own pages plus the owner's `settings.searchUrls`, kept to the
 * board's own hosts. On an incremental source one unreadable page (a matches feed that wants a
 * sign-in) does not lose the others; any other source needs every page, because absence from its
 * scan marks a listing delisted.
 */
export async function fetchSourceListings(
  source: Pick<Source, "fetch" | "pageExtractor" | "browserPreferred" | "incremental">,
  config: SourceConfig,
  profile: Profile,
  credential?: LlmCredential,
): Promise<Gig[]> {
  const extractor = source.pageExtractor;
  const cdpUrl = cdpUrlFrom(config);
  const preferred = config.settings?.browserPreferred ?? source.browserPreferred;
  if (!extractor || preferred !== true || !cdpUrl) return source.fetch(config, profile, credential);

  let browserChallenge: VerificationChallengeError | undefined;
  const urls = [...new Set([...extractor.pageUrls, ...extractor.allowedOrigins.flatMap((origin) => boardSearchUrls(config, origin))])];
  const gigs = new Map<string, Gig>();
  for (const url of urls) {
    try {
      const listings = await withBrowserSession({
        sourceId: config.id,
        allowedOrigins: [...extractor.allowedOrigins],
        url,
        cdpUrl,
        attended: false,
        // These are public listing pages. The shared session helper detects verification before reading them.
        isAuthenticated: async () => true,
      }, (page) => page.evaluate<unknown[]>(extractor.script));
      for (const gig of extractor.normalize(listings)) if (!gigs.has(gig.externalId)) gigs.set(gig.externalId, gig);
    } catch (error) {
      if (!source.incremental) gigs.clear();
      // A challenge or a missing browser covers the whole board: opening more pages only repeats it.
      if (error instanceof VerificationChallengeError) browserChallenge = error;
      if (!source.incremental || browserChallenge || error instanceof BrowserAttachError) break;
    }
  }
  if (gigs.size > 0) return [...gigs.values()];

  try {
    return await source.fetch(config, profile, credential);
  } catch (error) {
    if (error instanceof VerificationChallengeError) throw error;
    throw browserChallenge ?? error;
  }
}
