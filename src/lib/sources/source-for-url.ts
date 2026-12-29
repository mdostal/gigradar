import { platformForSource } from "../accounts/platforms.js";
import type { SourceConfig } from "../types.js";
import { resolveAllowedOrigins } from "./origins.js";

/** The part of a configured source this lookup reads. */
export type SourceHosts = Pick<SourceConfig, "id"> & { settings?: Record<string, unknown> };

const bareHost = (value: string) => value.trim().toLowerCase().replace(/^www\./, "");

function hostOf(value: string): string | undefined {
  const url = URL.parse(value.trim());
  return url && (url.protocol === "https:" || url.protocol === "http:") && url.hostname ? bareHost(url.hostname) : undefined;
}

/**
 * The domains a configured source reads (#564): its allowed origins (the
 * built-in registry or `settings.allowedOrigins`), the home of the platform
 * that claims it, and the `settings.url` a config-driven source scans.
 */
function sourceDomains(source: SourceHosts): string[] {
  const domains = [
    ...(resolveAllowedOrigins(source.id, source as SourceConfig) ?? []).map(bareHost),
    hostOf(platformForSource(source.id).home),
    typeof source.settings?.url === "string" ? hostOf(source.settings.url) : undefined,
  ];
  return [...new Set(domains.filter((d): d is string => Boolean(d)))];
}

/**
 * The configured source a job URL belongs to, by its host (#564): the first
 * URL whose host is (or is a subdomain of) a domain a configured source
 * reads. The longest matching domain wins, then the earlier source in
 * config. Undefined when no URL maps to a configured source, so a caller
 * files the job under `import`.
 */
export function sourceForUrls(
  urls: readonly (string | null | undefined)[],
  sources: readonly SourceHosts[],
): { sourceId: string; host: string } | undefined {
  const domains = sources.map((source) => ({ id: source.id, domains: sourceDomains(source) }));
  for (const url of urls) {
    const host = url ? hostOf(url) : undefined;
    if (!host) continue;
    let best: { sourceId: string; length: number } | undefined;
    for (const source of domains) {
      for (const domain of source.domains) {
        if ((host === domain || host.endsWith(`.${domain}`)) && domain.length > (best?.length ?? 0)) {
          best = { sourceId: source.id, length: domain.length };
        }
      }
    }
    if (best) return { sourceId: best.sourceId, host };
  }
  return undefined;
}

/** The configured sources in a raw (unresolved) config document; an entry without a string id is skipped. */
export function configuredSourceHosts(raw: Record<string, unknown> | null | undefined): SourceHosts[] {
  const sources = raw?.sources;
  if (!Array.isArray(sources)) return [];
  return sources.filter((s): s is SourceHosts => typeof s === "object" && s !== null && typeof (s as { id?: unknown }).id === "string")
    .map((s) => ({ id: s.id, settings: typeof s.settings === "object" && s.settings !== null ? s.settings : undefined }));
}
