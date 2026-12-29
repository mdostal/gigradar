// The platform id an application url belongs to (PANT-1863), split out of
// queue.ts (PANT-3110) so pure code (application tags) can use it without
// the store. queue.ts re-exports it.

/** Hosts whose every posting goes through one known application flow. */
const PLATFORM_HOSTS: [suffix: string, platform: string][] = [
  ["greenhouse.io", "greenhouse"],
  ["lever.co", "lever"],
  ["ashbyhq.com", "ashby"],
  ["apply.workable.com", "workable"],
  ["smartrecruiters.com", "smartrecruiters"],
  // PANT-3142: the remaining ATSes a board feed names as the employer's application page.
  ["rippling.com", "rippling"],
  ["rippling-ats.com", "rippling"],
  ["breezy.hr", "breezy"],
  ["theladders.com", "ladders"],
  // PANT-1963: a board-hosted application (Indeed Apply, ZipRecruiter
  // 1-Click) is rate-limited per board, whatever its regional host.
  ["indeed.com", "indeed"],
  ["ziprecruiter.com", "ziprecruiter"],
  ["dice.com", "dice"],
  ["glassdoor.com", "glassdoor"],
  ["monster.com", "monster"],
];

/**
 * The platform id an application url belongs to, used as the queue's
 * `platform` and the rate-limit key: the known applicant-tracking hosts
 * (boards.greenhouse.io and job-boards.greenhouse.io -> "greenhouse",
 * jobs.lever.co -> "lever", jobs.ashbyhq.com -> "ashby",
 * apply.workable.com -> "workable", jobs.smartrecruiters.com ->
 * "smartrecruiters", ats.rippling.com -> "rippling", <employer>.breezy.hr
 * -> "breezy"), linkedin.com/jobs -> "linkedin-easy-apply", and
 * otherwise the hostname without "www.". "unknown" for something that is
 * not a url.
 */
export function platformForUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "unknown";
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (!host) return "unknown";
  for (const [suffix, platform] of PLATFORM_HOSTS) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return platform;
  }
  if ((host === "linkedin.com" || host.endsWith(".linkedin.com")) && /^\/jobs(\/|$)/.test(parsed.pathname)) {
    return "linkedin-easy-apply";
  }
  return host;
}

/** Every id `platformForUrl()` names for a known flow (not a bare host). */
export const KNOWN_APPLY_PLATFORMS: ReadonlySet<string> = new Set([...PLATFORM_HOSTS.map(([, platform]) => platform), "linkedin-easy-apply"]);
