import { PROFILE_LAYOUT_CHECKED_AT, PROFILE_SELECTORS, profileExtractorScript } from "./profile-extractors.js";

// Accounts registry (PANT-1941, #349): what gigradar knows about each
// platform an applicant keeps an account on -- where the profile lives,
// where programs and notifications live, and which sources and trackers
// read it. Plain data, safe to import from a client component (no fs, no
// playwright), same posture as src/lib/sources/origins.ts.
//
// Every address here is either one the codebase already drives (a tracker's
// applications page, a source's sign-in page) or is marked
// `confirmed: false`. Many boards are single-page apps that answer 200 for
// any path, so an unconfirmed address is shown as a hint, never trusted.
//
// A site that is not built in registers its own descriptor from the user
// layer with `registerPlatform()`; no core edit is needed. A source or
// tracker id that no descriptor claims gets a bare descriptor named after
// the id (`platformForSource()`), so a custom source still gets an account.
//
// The profile-edit and sign-in addresses repeat SOURCE_PROFILE_URLS and
// SOURCE_LOGIN_URLS in src/lib/sources/origins.ts (a test keeps them equal).

export interface PlatformPage {
  label: string;
  url: string;
  /** True only when gigradar already drives this page or it was checked live. */
  confirmed: boolean;
  /** ISO date (YYYY-MM-DD) this address was last checked on a signed-in page. */
  checkedAt?: string;
}

export interface PlatformMcpOAuthConfig {
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  /** Keys into a SourceConfig's settings (resolved via env: references). */
  clientIdSetting: string;
  clientSecretSetting: string;
}

export interface PlatformMcpConfig {
  /** Official MCP server endpoint URL (HTTPS). */
  endpoint: string;
  /** OAuth 2.0 configuration for connecting the board's MCP server once. */
  oauth: PlatformMcpOAuthConfig;
  /**
   * Tool names known to be read-only on this board's MCP server.
   * Any tool not in this list — including new or unknown tools — is classed as write.
   */
  readOnlyTools: readonly string[];
}

export interface PlatformDescriptor {
  /** Stable id; an account's `platform` field names it. */
  id: string;
  label: string;
  home: string;
  /** Source ids that read this platform. */
  sourceIds: readonly string[];
  /** Tracker ids that read this platform's applications. */
  trackerIds: readonly string[];
  /** Shape of a public profile address, `{handle}` standing for the account's handle. */
  publicProfilePattern?: string;
  /** Your own profile page and its edit page / detail tabs. */
  profilePages: readonly PlatformPage[];
  /** Talent networks, applications and other programs you join. */
  programPages: readonly PlatformPage[];
  /** Where the platform shows notifications and messages. */
  notificationPages: readonly PlatformPage[];
  /** Read-only expression to evaluate on a rendered profile page. Returns JSON. */
  profileExtractorScript?: string;
  /** ISO date (YYYY-MM-DD) this platform's profile layout was last checked on a signed-in page. */
  profileLayoutCheckedAt?: string;
  /** Public release notes, announcements, or blog when known. */
  changelogPages?: readonly PlatformPage[];
  /** Sign-in page, when one is known. */
  signInUrl?: string;
  /** Official MCP server published by the board, when one exists. */
  mcp?: PlatformMcpConfig;
  /**
   * Other names an application channel may use for this platform (PANT-3110),
   * lower case: `linkedin-feed`, `a.team`. `resolveBoardId()` reads them.
   */
  aliases?: readonly string[];
  /** Hosts that belong to this platform besides `home`'s, without `www.`. */
  hosts?: readonly string[];
}

const page = (label: string, url: string, confirmed: boolean, checkedAt?: string): PlatformPage =>
  checkedAt ? { label, url, confirmed, checkedAt } : { label, url, confirmed };

/** The boards gigradar ships a source or tracker for, plus LinkedIn. */
export const BUILTIN_PLATFORMS: readonly PlatformDescriptor[] = [
  {
    id: "linkedin",
    profileExtractorScript: profileExtractorScript(PROFILE_SELECTORS.linkedin),
    profileLayoutCheckedAt: PROFILE_LAYOUT_CHECKED_AT.linkedin,
    label: "LinkedIn",
    home: "https://www.linkedin.com/",
    aliases: ["linkedin-feed", "linkedin-easy-apply", "linkedin easy apply"],
    sourceIds: ["linkedin", "linkedin-feed"],
    trackerIds: ["linkedin"],
    publicProfilePattern: "https://www.linkedin.com/in/{handle}",
    // /in/me redirects to the signed-in member's own profile (checked live 2026-12-14).
    profilePages: [
      page("Your profile", "https://www.linkedin.com/in/me", true, "2026-12-14"),
      page("Experience", "https://www.linkedin.com/in/me/details/experience/", true, "2026-12-14"),
      page("Skills", "https://www.linkedin.com/in/me/details/skills/", true, "2026-12-14"),
      page("Job-seeking preferences", "https://www.linkedin.com/jobs/preferences/", false, "2026-12-14"),
    ],
    programPages: [page("Jobs tracker", "https://www.linkedin.com/jobs-tracker/", true)],
    // Answers with a sign-in redirect when signed out (checked live).
    notificationPages: [
      page("Notifications", "https://www.linkedin.com/notifications/", true),
      page("Messaging", "https://www.linkedin.com/messaging/", false),
    ],
    changelogPages: [page("LinkedIn member blog", "https://www.linkedin.com/blog/member", true)],
    signInUrl: "https://www.linkedin.com/login",
  },
  {
    id: "wellfound",
    profileExtractorScript: profileExtractorScript(PROFILE_SELECTORS.wellfound),
    profileLayoutCheckedAt: PROFILE_LAYOUT_CHECKED_AT.wellfound,
    label: "Wellfound",
    home: "https://wellfound.com/",
    aliases: ["angellist", "angel.co"],
    hosts: ["angel.co"],
    sourceIds: ["wellfound"],
    trackerIds: ["wellfound"],
    profilePages: [
      page("Edit profile", "https://wellfound.com/profile/edit", true, "2026-12-14"),
      page("Job-seeking preferences", "https://wellfound.com/profile/edit/preferences", false, "2026-12-14"),
      page("Account settings", "https://wellfound.com/settings", false, "2026-12-14"),
    ],
    programPages: [
      page("Applications", "https://wellfound.com/jobs/applications", true),
      page("Archived applications", "https://wellfound.com/jobs/applications/archived", true),
    ],
    notificationPages: [],
    changelogPages: [page("Wellfound blog", "https://wellfound.com/blog/", true)],
    signInUrl: "https://wellfound.com/login",
  },
  {
    id: "gofractional",
    profileExtractorScript: profileExtractorScript(PROFILE_SELECTORS.gofractional),
    profileLayoutCheckedAt: PROFILE_LAYOUT_CHECKED_AT.gofractional,
    label: "GoFractional",
    home: "https://www.gofractional.com/",
    aliases: ["go fractional"],
    sourceIds: ["gofractional"],
    trackerIds: ["gofractional"],
    // Checked live 2026-12-14: /talent/profile redirects to a marketing page; editor lives on app.gofractional.com/profile.
    profilePages: [
      page("Edit profile", "https://app.gofractional.com/profile", true, "2026-12-14"),
      page("Experience", "https://app.gofractional.com/profile/experience", false, "2026-12-14"),
      page("Preferences", "https://app.gofractional.com/profile/preferences", false, "2026-12-14"),
    ],
    programPages: [page("Work (applications and engagements)", "https://app.gofractional.com/work", true)],
    notificationPages: [],
    changelogPages: [page("Go Fractional blog", "https://www.gofractional.com/blog", true)],
    signInUrl: "https://www.gofractional.com/login",
    mcp: {
      endpoint: "https://www.gofractional.com/mcp",
      oauth: {
        authorizeUrl: "https://www.gofractional.com/oauth/authorize",
        tokenUrl: "https://www.gofractional.com/oauth/token",
        scope: "mcp",
        clientIdSetting: "mcpClientId",
        clientSecretSetting: "mcpClientSecret",
      },
      readOnlyTools: [
        "search_jobs",
        "get_job",
        "list_my_applications",
        "get_my_profile",
        "get_profile_refresh_guide",
      ],
    },
  },
  {
    id: "ateam",
    profileExtractorScript: profileExtractorScript(PROFILE_SELECTORS.ateam),
    profileLayoutCheckedAt: PROFILE_LAYOUT_CHECKED_AT.ateam,
    label: "A.Team",
    home: "https://platform.a.team/",
    aliases: ["a.team", "a-team"],
    hosts: ["a.team"],
    sourceIds: ["ateam"],
    trackerIds: ["ateam"],
    publicProfilePattern: "https://platform.a.team/{handle}",
    // Checked live 2026-12-14: /profile rendered no profile; profiles live at /{handle}.
    profilePages: [
      page("Profile", "https://platform.a.team/{handle}", true, "2026-12-14"),
      page("Account settings", "https://platform.a.team/settings", false, "2026-12-14"),
    ],
    programPages: [
      page("Mission Control", "https://platform.a.team/mission-control/all", true),
      page("Applied missions", "https://platform.a.team/mission-control/applied", true),
    ],
    notificationPages: [],
    signInUrl: "https://platform.a.team/mission-control/all",
  },
  {
    id: "braintrust",
    profileExtractorScript: profileExtractorScript(PROFILE_SELECTORS.braintrust),
    profileLayoutCheckedAt: PROFILE_LAYOUT_CHECKED_AT.braintrust,
    label: "Braintrust",
    home: "https://app.usebraintrust.com/",
    hosts: ["usebraintrust.com"],
    sourceIds: ["braintrust"],
    trackerIds: ["braintrust"],
    // Checked live 2026-12-14.
    profilePages: [
      page("Profile", "https://app.usebraintrust.com/profile", true, "2026-12-14"),
      page("Experience", "https://app.usebraintrust.com/profile/experience", false, "2026-12-14"),
      page("Preferences", "https://app.usebraintrust.com/profile/preferences", false, "2026-12-14"),
    ],
    programPages: [page("Applications", "https://app.usebraintrust.com/my-work/applications", true)],
    notificationPages: [],
  },
  {
    id: "fractionaljobs",
    label: "FractionalJobs",
    home: "https://www.fractionaljobs.io/",
    aliases: ["fractional jobs", "fractionaljobs.io"],
    sourceIds: ["fractionaljobs"],
    trackerIds: ["fractionaljobs"],
    profilePages: [],
    programPages: [page("Talent", "https://www.fractionaljobs.io/talent", true)],
    notificationPages: [],
  },
  {
    id: "fractionus",
    label: "Fractionus",
    home: "https://fractionus.com/jobs",
    sourceIds: ["fractionus"],
    trackerIds: [],
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "fractionalfinders",
    label: "FractionalFinders",
    home: "https://www.fractionalfinders.com/jobs",
    sourceIds: ["fractionalfinders"],
    trackerIds: [],
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    // PANT-1960: every Ladders address here is unconfirmed (no Ladders
    // account was available when the source was built).
    id: "ladders",
    label: "Ladders",
    home: "https://www.theladders.com/",
    aliases: ["theladders", "the ladders"],
    hosts: ["theladders.com"],
    sourceIds: ["ladders"],
    trackerIds: [],
    profilePages: [page("Profile", "https://www.theladders.com/member/profile", false)],
    programPages: [page("Matches", "https://www.theladders.com/jobs/matches", false)],
    notificationPages: [],
    signInUrl: "https://www.theladders.com/login",
  },
  // PANT-1961: aggregator boards with their own resume matching. Every
  // address is unconfirmed (no account was available); they repeat
  // origins.ts and the matches pages in sources/talenthop.ts, jobgether.ts.
  {
    id: "talenthop",
    label: "TalentHop",
    home: "https://talenthop.com/",
    sourceIds: ["talenthop"],
    trackerIds: [],
    profilePages: [page("Resume and preferences", "https://talenthop.com/profile/preferences", false)],
    programPages: [page("Matches", "https://talenthop.com/matches", false)],
    notificationPages: [],
    signInUrl: "https://talenthop.com/login",
  },
  {
    id: "jobgether",
    label: "Jobgether",
    home: "https://jobgether.com/",
    sourceIds: ["jobgether"],
    trackerIds: [],
    profilePages: [page("Resume and preferences", "https://jobgether.com/dashboard/preferences", false)],
    programPages: [page("Matches", "https://jobgether.com/dashboard/matches", false)],
    notificationPages: [],
    signInUrl: "https://jobgether.com/login",
  },
  {
    id: "axialsearch",
    label: "Axial Search",
    home: "https://axialsearch.com/jobs",
    sourceIds: ["axialsearch"],
    trackerIds: [],
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "builtin",
    profileExtractorScript: profileExtractorScript(PROFILE_SELECTORS.builtin),
    label: "BuiltIn",
    home: "https://builtin.com/",
    aliases: ["built in", "built-in", "builtin-signed-in"],
    // PANT-1963: the signed-in source, its applied tracker and every address
    // added for them are unconfirmed (no Built In account was available).
    sourceIds: ["builtin", "builtin-signed-in"],
    trackerIds: ["builtin"],
    profilePages: [page("Profile", "https://builtin.com/my-profile", false)],
    programPages: [page("Applied jobs", "https://builtin.com/my-jobs/applied", false)],
    notificationPages: [],
    signInUrl: "https://builtin.com/auth/login",
  },
  // PANT-1963: the major job boards. Every address below is unconfirmed (no
  // account on any of them was available when the sources were built).
  {
    id: "indeed",
    label: "Indeed",
    home: "https://www.indeed.com/",
    sourceIds: ["indeed"],
    trackerIds: ["indeed"],
    profilePages: [page("Profile", "https://profile.indeed.com/", false)],
    programPages: [page("Applied jobs", "https://myjobs.indeed.com/applied", false)],
    notificationPages: [],
    signInUrl: "https://secure.indeed.com/auth",
  },
  {
    id: "ziprecruiter",
    label: "ZipRecruiter",
    home: "https://www.ziprecruiter.com/",
    aliases: ["zip recruiter"],
    sourceIds: ["ziprecruiter"],
    trackerIds: ["ziprecruiter"],
    profilePages: [page("Profile", "https://www.ziprecruiter.com/candidate/profile", false)],
    programPages: [page("Applied jobs", "https://www.ziprecruiter.com/candidate/my-jobs/applied", false)],
    notificationPages: [],
    signInUrl: "https://www.ziprecruiter.com/authn/login",
  },
  {
    id: "dice",
    label: "Dice",
    home: "https://www.dice.com/",
    sourceIds: ["dice"],
    trackerIds: ["dice"],
    profilePages: [page("Profile", "https://www.dice.com/dashboard/profiles", false)],
    programPages: [page("Applied jobs", "https://www.dice.com/dashboard/jobs/applied", false)],
    notificationPages: [],
    signInUrl: "https://www.dice.com/dashboard/login",
  },
  {
    id: "glassdoor",
    label: "Glassdoor",
    home: "https://www.glassdoor.com/",
    sourceIds: ["glassdoor"],
    trackerIds: ["glassdoor"],
    profilePages: [page("Profile", "https://www.glassdoor.com/member/profile/index.htm", false)],
    programPages: [page("Applied jobs", "https://www.glassdoor.com/member/jobs/applied", false)],
    notificationPages: [],
    signInUrl: "https://www.glassdoor.com/profile/login_input.htm",
  },
  // PANT-1965: free-tier long-tail boards, read-only (no board-side apply,
  // so no tracker). The feed boards need no account; the browser boards'
  // sign-in pages are guesses NOT live-verified.
  {
    id: "remotive",
    label: "Remotive",
    home: "https://remotive.com/",
    sourceIds: ["remotive"],
    trackerIds: [],
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "himalayas",
    label: "Himalayas",
    home: "https://himalayas.app/",
    sourceIds: ["himalayas"],
    trackerIds: [],
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "weworkremotely",
    label: "We Work Remotely",
    home: "https://weworkremotely.com/",
    aliases: ["wwr", "we work remotely"],
    sourceIds: ["weworkremotely"],
    trackerIds: [],
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "lensa",
    label: "Lensa",
    home: "https://lensa.com/",
    sourceIds: ["lensa"],
    trackerIds: [],
    profilePages: [page("Profile", "https://lensa.com/profile", false)],
    programPages: [],
    notificationPages: [],
    signInUrl: "https://lensa.com/login",
  },
  {
    id: "jooble",
    label: "Jooble",
    home: "https://jooble.org/",
    sourceIds: ["jooble"],
    trackerIds: [],
    profilePages: [page("Profile", "https://jooble.org/profile", false)],
    programPages: [],
    notificationPages: [],
    signInUrl: "https://jooble.org/login",
  },
  {
    id: "simplyhired",
    label: "SimplyHired",
    home: "https://www.simplyhired.com/",
    sourceIds: ["simplyhired"],
    trackerIds: [],
    profilePages: [page("Profile", "https://www.simplyhired.com/profile", false)],
    programPages: [],
    notificationPages: [],
    signInUrl: "https://www.simplyhired.com/login",
  },
  {
    id: "hiringcafe",
    label: "Hiring Cafe",
    home: "https://hiring.cafe/",
    aliases: ["hiring.cafe", "hiring cafe"],
    sourceIds: ["hiringcafe"],
    trackerIds: [],
    profilePages: [page("Profile", "https://hiring.cafe/profile", false)],
    programPages: [],
    notificationPages: [],
    signInUrl: "https://hiring.cafe/",
  },
  // ATS candidate accounts (PANT-1962): no source, read from a signed-in browser.
  {
    id: "mygreenhouse",
    label: "MyGreenhouse",
    // Sends a signed-out visitor to /users/sign_in (checked live 2026-12-05).
    home: "https://my.greenhouse.io/",
    aliases: ["my greenhouse"],
    sourceIds: [],
    trackerIds: ["mygreenhouse"],
    profilePages: [],
    // The signed-in applications list was not seen live.
    programPages: [page("Applications", "https://my.greenhouse.io/", false)],
    notificationPages: [],
    // Signs in with a one-time code it emails each time; the person types it.
    signInUrl: "https://my.greenhouse.io/users/sign_in",
  },
  {
    id: "workday",
    label: "Workday (one entry, a tenant per employer)",
    home: "https://www.workday.com/",
    sourceIds: [],
    trackerIds: ["workday"],
    profilePages: [],
    // Each tenant's candidate home, <tenant>.wdN.myworkdayjobs.com/<site>/userHome,
    // sends a signed-out visitor to /<site>/login (checked live 2026-12-05).
    // The tenants are on the one Workday account entry (`tenants`), not here.
    programPages: [],
    notificationPages: [],
  },
];

const registry = new Map<string, PlatformDescriptor>(BUILTIN_PLATFORMS.map((p) => [p.id, p]));

/** Adds a platform from the user layer. A duplicate id throws, like `registerTracker()`. */
export function registerPlatform(p: PlatformDescriptor): void {
  if (registry.has(p.id)) throw new Error(`duplicate platform id: ${p.id}`);
  registry.set(p.id, p);
}

export function getPlatform(id: string): PlatformDescriptor | undefined {
  return registry.get(id);
}

export function listPlatforms(): PlatformDescriptor[] {
  return [...registry.values()];
}

/** A descriptor for an id no registered platform claims: named after the id, no pages. */
function barePlatform(id: string): PlatformDescriptor {
  return { id, label: id, home: "", sourceIds: [id], trackerIds: [], profilePages: [], programPages: [], notificationPages: [] };
}

/** The platform a source reads. Falls back to a bare descriptor named after the source id. */
export function platformForSource(sourceId: string): PlatformDescriptor {
  for (const p of registry.values()) if (p.sourceIds.includes(sourceId)) return p;
  return registry.get(sourceId) ?? barePlatform(sourceId);
}

/**
 * The platform a tracker reads. `trackerSourceId` is the configured source
 * the tracker reads (`trackerSourceId(t)` in src/lib/trackers/tracker.ts);
 * it decides when no descriptor lists the tracker id.
 */
export function platformForTracker(trackerId: string, trackerSourceId?: string): PlatformDescriptor {
  for (const p of registry.values()) if (p.trackerIds.includes(trackerId)) return p;
  return platformForSource(trackerSourceId ?? trackerId);
}

/** Owner aliases from `Config.platformAliases`, keyed by platform id. */
export type PlatformAliases = Record<string, { aliases?: readonly string[]; hosts?: readonly string[] }>;

/** `value` as a bare lower-case host when it looks like one (`Jobs.Lever.co`, a URL), else undefined. */
function hostOf(value: string): string | undefined {
  let text = value;
  if (text.includes("://")) {
    try {
      text = new URL(text).hostname;
    } catch {
      return undefined;
    }
  }
  const host = text.replace(/^www\./, "").replace(/\/.*$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : undefined;
}

const onHost = (host: string | undefined, hosts: readonly string[]) =>
  host !== undefined && hosts.some((h) => host === h || host.endsWith(`.${h}`));

/**
 * The platform id a channel token or host names (PANT-3110): a registered
 * id, then a registered platform's aliases, source ids and hosts (its
 * `home` host included), then the owner's `configAliases`, whose keys are
 * ids too. Case-insensitive. Undefined when nothing claims it. Config
 * aliases are passed in, never written into the registry.
 */
export function resolveBoardId(nameOrHost: string, configAliases?: PlatformAliases): string | undefined {
  const name = nameOrHost.trim().toLowerCase();
  if (!name) return undefined;
  if (registry.has(name)) return name;
  const host = hostOf(name);
  for (const p of registry.values()) {
    if (p.aliases?.some((a) => a.toLowerCase() === name) || p.sourceIds.includes(name)) return p.id;
  }
  for (const p of registry.values()) {
    const hosts = [...(p.hosts ?? []), ...(p.home ? [hostOf(p.home.toLowerCase())!] : [])].filter(Boolean);
    if (onHost(host, hosts.map((h) => h.toLowerCase()))) return p.id;
  }
  for (const [id, extra] of Object.entries(configAliases ?? {})) {
    if (id.toLowerCase() === name || extra.aliases?.some((a) => a.toLowerCase() === name)) return id;
    if (onHost(host, (extra.hosts ?? []).map((h) => h.toLowerCase()))) return id;
  }
  return undefined;
}

/** Test seam: drop every user-layer registration. */
export function resetPlatformRegistryForTests(): void {
  registry.clear();
  for (const p of BUILTIN_PLATFORMS) registry.set(p.id, p);
}
