import { publicJobSearch } from "./public-job-search.js";
import { withBrowserSession } from "../auth/browser-session.js";
import { cdpUrlFrom } from "../trackers/extract.js";
import type { Gig, Profile, SourceConfig } from "../types.js";
import type { LlmCredential } from "../config/env-store.js";
import type { Source } from "./source.js";
import { VerificationChallengeError } from "./verification-challenge.js";

/** The provider's normal fetch is still available if the attached profile cannot read the listings. */
export async function fetchSourceListings(
  source: Pick<Source, "fetch" | "pageExtractor" | "browserPreferred">,
  config: SourceConfig,
  profile: Profile,
  credential?: LlmCredential,
): Promise<Gig[]> {
  const publicJobs = await publicJobSearch(config);
  if (publicJobs !== undefined) return publicJobs;
  const extractor = source.pageExtractor;
  const cdpUrl = cdpUrlFrom(config);
  const preferred = config.settings?.browserPreferred ?? source.browserPreferred;
  if (!extractor || preferred !== true || !cdpUrl) return source.fetch(config, profile, credential);

  let browserChallenge: VerificationChallengeError | undefined;
  try {
    const gigs: Gig[] = [];
    for (const url of extractor.pageUrls) {
      const listings = await withBrowserSession({
        sourceId: config.id,
        allowedOrigins: [...extractor.allowedOrigins],
        url,
        cdpUrl,
        attended: false,
        // These are public listing pages. The shared session helper detects verification before reading them.
        isAuthenticated: async () => true,
      }, (page) => page.evaluate<unknown[]>(extractor.script));
      gigs.push(...extractor.normalize(listings));
    }
    if (gigs.length > 0) return gigs;
  } catch (error) {
    if (error instanceof VerificationChallengeError) browserChallenge = error;
  }

  try {
    return await source.fetch(config, profile, credential);
  } catch (error) {
    if (error instanceof VerificationChallengeError) throw error;
    throw browserChallenge ?? error;
  }
}
