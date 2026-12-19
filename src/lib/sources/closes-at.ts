/**
 * Normalizes a closing date a source stated (a JobPosting's `validThrough`,
 * an RFP or grant deadline) to an ISO string for `Gig.closesAt`.
 *
 * A date with no time ("2026-12-31") is kept as that date; the daily brief
 * treats it as the end of that day. Anything that is not a real date
 * returns undefined: a closing date is only ever what the source said,
 * never a guess (PANT-1910).
 */
export function normalizeClosesAt(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length === 0) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return Number.isNaN(Date.parse(`${text}T00:00:00Z`)) ? undefined : text;
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString();
}

/**
 * The instant a stored `closesAt` stops being open, in ms. A date-only
 * value closes at the end of that UTC day.
 */
export function closesAtMs(closesAt: string | undefined): number | undefined {
  if (!closesAt) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(closesAt)) {
    const ms = Date.parse(`${closesAt}T23:59:59Z`);
    return Number.isNaN(ms) ? undefined : ms;
  }
  const ms = Date.parse(closesAt);
  return Number.isNaN(ms) ? undefined : ms;
}
