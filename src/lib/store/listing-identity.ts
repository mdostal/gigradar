/**
 * What makes two URLs the same listing: a LinkedIn job id, otherwise the
 * URL without its fragment and `utm_*` parameters. Undefined for anything
 * that is not an http(s) URL.
 */
export function listingIdentity(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const linkedinJob = /^(?:www\.)?linkedin\.com$/.test(url.hostname)
      ? url.pathname.match(/^\/jobs\/view\/(?:[^/]*-)?(\d+)\/?$/)?.[1]
      : undefined;
    if (linkedinJob) return `linkedin:${linkedinJob}`;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return undefined;
  }
}

/** Match board IDs only on known listing routes, scoped by board. */
export function boardListingId(value: string): string | undefined {
  const identity = listingIdentity(value);
  if (identity?.startsWith("linkedin:")) return identity;
  if (!identity) return undefined;
  const url = new URL(identity);
  if (/^(?:www\.)?gofractional\.com$/.test(url.hostname)) {
    const id = url.pathname.match(/^\/job\/(?:[^/]*-)?([a-z0-9]{8})\/?$/i)?.[1];
    if (id) return `gofractional:${id.toLowerCase()}`;
  }
  return undefined;
}
