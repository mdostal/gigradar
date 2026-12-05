export function interviewNotesHref(gigKey: string, roundId: number): string {
  return `/gigs/${encodeURIComponent(gigKey)}/interview/notes/${roundId}`;
}

export function roundActionLink(link: string | null): string | undefined {
  return link && /^https?:\/\//i.test(link) ? link : undefined;
}
