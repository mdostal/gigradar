export function interviewNotesHref(gigKey: string, roundId: number): string {
  return `/gigs/${encodeURIComponent(gigKey)}/interview/notes/${roundId}`;
}

export function roundActionLink(link: string | null): string | undefined {
  return link && /^https?:\/\//i.test(link) ? link : undefined;
}

/** Match the evidence formats used by round imports and mail deadlines. */
export function mailRoundEvidence(evidence: string | undefined): string | undefined {
  if (!evidence?.startsWith("[")) return undefined;
  try {
    const value: unknown = JSON.parse(evidence);
    if (Array.isArray(value) && typeof value[1] === "string") return `mail:${value[1]}`;
  } catch { /* Older deadline evidence can be plain text. */ }
}
