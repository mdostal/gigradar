import { assessGig, type GigAssessment } from "../../lib/apply/assess.js";
import { readRawConfig } from "../../lib/config/save.js";
import { ConfigSchema } from "../../lib/config/schema.js";
import type { Config, Gig } from "../../lib/types.js";

/**
 * a-imports-assessed (PANT-3103): the `assess` callback the importers pass
 * to the store, so a gig they create is stored with the tier, band and score
 * assessGig() gives it. Reads the saved (raw, unresolved) config, like
 * check_submit: judging a gig needs the profile and groups, never a secret.
 * Undefined when the config is unreadable or not complete yet, so recording
 * an application is never refused for it; the gig is then stored unassessed.
 */
export function assessFromSavedConfig(): ((gig: Gig) => GigAssessment) | undefined {
  let raw: unknown;
  try {
    raw = readRawConfig();
  } catch {
    return undefined;
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const config = parsed.data as Config;
  return (gig) => assessGig(gig, config);
}
