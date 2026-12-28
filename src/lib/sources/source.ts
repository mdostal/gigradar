import type { PageExtractor } from "./page-extractor.js";
import type { DraftFormat, Gig, SourceConfig, Profile } from "../types.js";
import type { LlmCredential } from "../config/env-store.js";

/**
 * The plugin contract every source implements. Add a platform by implementing
 * this and registering it — the rest of the system (gate, ranking, apply)
 * never needs to know which source a gig came from.
 *
 * Mirrors the pluggable-interface pattern from mapstack's Dataset interface.
 */
export interface Source {
  /** Stable id, e.g. "fractional-jobs", "go-fractional", "braintrust". */
  id: string;
  /** Human label for the UI. */
  label: string;
  /**
   * Does this source need an authenticated browser session / API key?
   * The runner surfaces this so the user knows what to turn on.
   */
  auth: "none" | "api-key" | "browser-session" | "oauth";
  /**
   * Fetch current listings and normalize them to Gig[].
   * MUST return real per-listing urls (never a search page) and set `stage`
   * where the source exposes it. Throw on auth failure so the runner can
   * report "needs login" instead of silently returning zero.
   *
   * `credential`: an optional trailing parameter (llm-custom-sources epic;
   * widened from a raw `apiKey?: string` by llm-provider-harness's
   * custom-llm-source-credential-migration story, so BOTH api-key
   * multi-provider mode AND claude-code-harness mode reach real scanning) —
   * every hand-written adapter ignores it (TS structural typing already
   * allows an implementation to declare fewer parameters than the
   * interface, so none of them need to change). Only `customLlmSource`
   * (src/lib/sources/custom-llm-source.ts) and `gmailDigestSource`
   * (src/lib/sources/gmail-digest-source.ts) read it, to construct their
   * own LLM client — resolved by the CALLER (runner.ts), never
   * module-scope, same discipline `stageApplication()`'s own `credential`
   * parameter already established.
   */
  fetch(cfg: SourceConfig, profile: Profile, credential?: LlmCredential): Promise<Gig[]>;
  /**
   * Optional: `fetch()` plus whether it read every page (#505). `complete`
   * is true when the source knows it read the whole board, false when it
   * knows it stopped early, null when it can't tell. The runner calls this
   * instead of `fetch()` when present and stores `complete` on that scan's
   * `source_runs` row; a source without it is stored as NULL.
   */
  fetchWithCoverage?(cfg: SourceConfig, profile: Profile, credential?: LlmCredential): Promise<{ gigs: Gig[]; complete: boolean | null }>;
  /**
   * platform-aware-application-drafting epic. This platform's real
   * application UX, when known with real confidence — see
   * `DraftFormat`'s own doc comment (types.ts) for what each value
   * means. Omitted means "no specific knowledge of this platform's real
   * apply flow" — `apply/draft.ts`'s `resolveApplicationFormat()` falls
   * back to `"cover-letter"`, today's original, universal shape, rather
   * than guessing. `SourceConfig.applicationFormat` (if set) always
   * overrides this default.
   */
  applicationFormat?: DraftFormat;
  /** Prefer the configured browser for scans when available. */
  browserPreferred?: boolean;
  /** Read JSON listings from a rendered page and normalize untrusted snapshot input. */
  pageExtractor?: PageExtractor<unknown> & {
    pageUrls: readonly string[];
    allowedOrigins: readonly string[];
    normalize(listings: unknown): Gig[];
  };
  /** A rolling feed where absence from a scan does not imply delisting. */
  incremental?: boolean;
  /**
   * This source reads the own page of listed gigs that a scan had closed
   * (`listAwaitingPageRead()`). Such a source used to drop closed postings
   * from its list, so the store takes an old "disappeared from <this source>"
   * note as no proof that the gig was only missing (#700).
   */
  readsClosedGigPages?: boolean;
}

/**
 * Thrown by a paginated source when a later page fails after one or more
 * earlier pages already succeeded. Carries the gigs already read so the
 * runner can still evaluate and persist them (with `isFullScan: false`,
 * so unseen gigs from later pages are never marked delisted) while still
 * reporting the source in `errors` / `incompleteSourceIds`.
 */
export class PartialSourceFetchError extends Error {
  readonly gigs: Gig[];
  constructor(message: string, gigs: Gig[], options?: ErrorOptions) {
    super(message, options);
    this.name = "PartialSourceFetchError";
    this.gigs = gigs;
  }
}

const registry = new Map<string, Source>();

export function registerSource(s: Source): void {
  if (registry.has(s.id)) throw new Error(`duplicate source id: ${s.id}`);
  registry.set(s.id, s);
}

export function getSource(id: string): Source | undefined {
  return registry.get(id);
}

export function listSources(): Source[] {
  return [...registry.values()];
}
