// The public listing is also the raw payload saved on each gig.
export function braintrustCompany(job: unknown): string | undefined {
  const name = (job as { employer?: { name?: unknown } } | null)?.employer?.name;
  return typeof name === "string" ? name.trim() || undefined : undefined;
}
