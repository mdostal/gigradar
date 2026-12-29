import { talenthopOrigin, talenthopPages } from "../sources/talenthop-pages.js";
import { PLATFORM_ORIGINS, SSO_IDP_ORIGINS, type SsoIdpId } from "../sources/origins.js";
import type { AccountSignInMethod } from "../types.js";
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

export const PUBLIC_SEARCH_ENDPOINTS = {
  dice: "https://candidate.mcp.dice.com/mcp",
  himalayas: "https://mcp.himalayas.app/mcp",
} as const;

/** OAuth treats unlisted tools as writes. Public mode denies them entirely. */
export type PlatformMcpConfig = {
  /** Official MCP server endpoint URL (HTTPS). */
  endpoint: string;
} & (
  | { mode?: "oauth"; oauth: PlatformMcpOAuthConfig; readOnlyTools: readonly string[] }
  | { mode: "public"; oauth?: never; readOnlyTools: readonly ["search_jobs"] }
);

export interface PlatformDescriptor {
  /** Optional visible account control for a read-only session probe. */
  signedInSelector?: string;
  /** Existing scan adapters refresh the session after dwelling on their projects page. */
  refreshAdapter?: "gofractional" | "ateam" | "wellfound";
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
  /** PANT-3192: 1 or 2 for the fractional and executive portals in the catalogue. */
  tier?: 1 | 2;
  /** The platform's inbox or messages, where it has one. */
  inboxPages?: readonly PlatformPage[];
  /** Signed-in inbox layout verification is independent of address verification. */
  inboxVerification?: CatalogueVerification;
  /** Where open projects, missions or roles are listed, where it has them. */
  openProjectPages?: readonly PlatformPage[];
  /** Where your own applications are listed, where it has them. */
  applicationPages?: readonly PlatformPage[];
  /** ISO date (YYYY-MM-DD) `signInUrl` was seen live. Without it the sign-in address is unverified. */
  signInCheckedAt?: string;
  /**
   * How an account signs in here, as metadata only: which buttons the
   * sign-in page offers. Never a credential; the owner's own method is on
   * their account entry (`AccountConfig.signIn`).
   */
  signInMethods?: readonly AccountSignInMethod[];
  /** Identity providers it signs in with, keys of `SSO_IDP_ORIGINS` (src/lib/sources/origins.ts). */
  ssoIdps?: readonly SsoIdpId[];
}

const page = (label: string, url: string, confirmed: boolean, checkedAt?: string): PlatformPage =>
  checkedAt ? { label, url, confirmed, checkedAt } : { label, url, confirmed };

/** The boards gigradar ships a source or tracker for, LinkedIn, and the fractional and executive portals (PANT-3192). */
export const BUILTIN_PLATFORMS: readonly PlatformDescriptor[] = [
  {
    id: "linkedin",
    inboxVerification: { status: "unverified" },
    signedInSelector: ".global-nav__me",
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
    // PANT-3192. The sign-in page answered 200 with a password form and
    // "Sign in with Apple" on 2026-12-20.
    tier: 1,
    signInCheckedAt: "2026-12-20",
    signInMethods: ["password", "apple"],
    inboxPages: [page("Messaging", "https://www.linkedin.com/messaging/", false)],
    openProjectPages: [page("Jobs", "https://www.linkedin.com/jobs/", false)],
    applicationPages: [page("Jobs tracker", "https://www.linkedin.com/jobs-tracker/", true)],
  },
  {
    id: "wellfound",
    inboxVerification: { status: "unverified" },
    refreshAdapter: "wellfound",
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
    // PANT-3192. The sign-in page offered "Continue with Google" next to an
    // email and password form on 2026-12-20.
    tier: 1,
    signInCheckedAt: "2026-12-20",
    signInMethods: ["password", "google"],
    ssoIdps: ["google"],
    inboxPages: [page("Messages", "https://wellfound.com/jobs/messages", false)],
    openProjectPages: [page("Jobs", "https://wellfound.com/jobs", false)],
    applicationPages: [page("Applications", "https://wellfound.com/jobs/applications", true)],
  },
  {
    id: "gofractional",
    inboxVerification: { status: "unverified" },
    inboxPages: [page("Messages", "https://app.gofractional.com/messages", false)],
    refreshAdapter: "gofractional",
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
      // Signed-in observations reported in #640 on 2026-12-21. Keep unconfirmed pending a live recheck.
      page("Work settings", "https://app.gofractional.com/settings/work", false, "2026-12-21"),
      page("Pro card", "https://app.gofractional.com/pro", false, "2026-12-21"),
    ],
    programPages: [
      page("Work (applications and engagements)", "https://app.gofractional.com/work", true),
      page("Community", "https://app.gofractional.com/community", false),
      page("Partnerships", "https://app.gofractional.com/partnerships", false),
    ],
    notificationPages: [page("Notification settings", "https://app.gofractional.com/settings/notifications", false)],
    changelogPages: [page("Go Fractional blog", "https://www.gofractional.com/blog", true)],
    signInUrl: "https://www.gofractional.com/login",
    // PANT-3192. The sign-in page sits behind a bot wall (HTTP 403 on
    // 2026-12-20), so its sign-in buttons were not seen.
    tier: 1,
    openProjectPages: [page("Jobs", "https://www.gofractional.com/jobs", true)],
    applicationPages: [page("Work (applications and engagements)", "https://app.gofractional.com/work", true)],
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
    refreshAdapter: "ateam",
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
    // PANT-3192. A signed-out visit lands on "Sign In" with "Continue with
    // Google" and "Continue with Github" (ateam.ts, live-verified 2026-08-30).
    tier: 1,
    signInCheckedAt: "2026-08-30",
    signInMethods: ["google", "github"],
    ssoIdps: ["google"],
    openProjectPages: [page("Mission Control", "https://platform.a.team/mission-control/all", true, "2026-08-30")],
    applicationPages: [page("Applied missions", "https://platform.a.team/mission-control/applied", true)],
  },
  {
    id: "braintrust",
    inboxVerification: { status: "unverified" },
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
    // PANT-3192. The sign-in page offered "Sign in with LinkedIn" and /jobs
    // rendered "Jobs" on 2026-12-20.
    tier: 1,
    signInUrl: "https://app.usebraintrust.com/login",
    signInCheckedAt: "2026-12-20",
    signInMethods: ["linkedin"],
    ssoIdps: ["linkedin"],
    inboxPages: [page("Messages", "https://app.usebraintrust.com/messages", false)],
    openProjectPages: [page("Jobs", "https://app.usebraintrust.com/jobs", true, "2026-12-20")],
    applicationPages: [page("Applications", "https://app.usebraintrust.com/my-work/applications", true)],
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
    id: "ladders",
    label: "Ladders",
    home: "https://www.theladders.com/",
    aliases: ["theladders", "the ladders"],
    hosts: ["theladders.com"],
    sourceIds: ["ladders"],
    trackerIds: [],
    profilePages: [
      page("Account settings", "https://www.theladders.com/account-info", true),
      page("Uploaded resumes", "https://www.theladders.com/my-resume", true),
    ],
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
    home: talenthopOrigin + "/",
    sourceIds: ["talenthop"],
    trackerIds: ["talenthop"],
    profilePages: [page("Job alerts", talenthopPages.alerts, true), page("Resumes", talenthopPages.resumes, true)],
    programPages: [page("Matches", talenthopPages.dashboard, true), page("Job tracker", talenthopPages.tracker, true)],
    applicationPages: [page("Job tracker", talenthopPages.tracker, true)],
    notificationPages: [page("Job alerts", talenthopPages.alerts, true)],
    signInUrl: talenthopOrigin + "/login",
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
    trackerIds: ["axialsearch"],
    profilePages: [page("Candidate portal", "https://axialsearch.com/profile", false), page("Settings", "https://axialsearch.com/profile/settings", false)],
    programPages: [page("Applications", "https://axialsearch.com/profile", false)],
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
    mcp: { mode: "public", endpoint: PUBLIC_SEARCH_ENDPOINTS.dice, readOnlyTools: ["search_jobs"] },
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
  // PANT-3981: Monster, a browser-session board with no tracker yet. Both
  // addresses are guesses NOT live-verified (monster.com answered 403).
  {
    id: "monster",
    label: "Monster",
    home: "https://www.monster.com/",
    sourceIds: ["monster"],
    trackerIds: [],
    profilePages: [page("Profile", "https://www.monster.com/profile/detail", false)],
    programPages: [],
    notificationPages: [],
    signInUrl: "https://www.monster.com/profile/auth/login",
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
    mcp: { mode: "public", endpoint: PUBLIC_SEARCH_ENDPOINTS.himalayas, readOnlyTools: ["search_jobs"] },
    label: "Himalayas",
    home: "https://himalayas.app/",
    sourceIds: ["himalayas"],
    trackerIds: [],
    profilePages: [
      { label: "Overview", url: "https://himalayas.app/profile/overview", confirmed: false },
      { label: "Experience", url: "https://himalayas.app/profile/experience", confirmed: false },
      { label: "Preferences", url: "https://himalayas.app/profile/preferences", confirmed: false },
      { label: "Privacy", url: "https://himalayas.app/settings/privacy", confirmed: false },
    ],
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
  // PANT-3982: local employers' own careers pages, which the owner lists in
  // the local-openings source's settings. No account and no single site.
  {
    id: "local-openings",
    label: "Local employers' careers pages",
    // No home site of its own: this is the posting standard the adapters read.
    home: "https://schema.org/JobPosting",
    sourceIds: ["local-openings"],
    trackerIds: [],
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  // PANT-3192: the fractional and executive portals with no hand-written
  // adapter. Addresses seen live on 2026-12-20 carry that date; the rest
  // are unverified hints. The origin allowlists are PLATFORM_ORIGINS in
  // src/lib/sources/origins.ts. The custom-llm presets (source-presets.ts)
  // read btg, catalant, shiny and contra under the same ids.
  {
    id: "btg",
    inboxVerification: { status: "unverified" },
    inboxPages: [page("Messages", "https://talent.businesstalentgroup.com/messages", false)],
    applicationPages: [page("Applications", "https://talent.businesstalentgroup.com/projects/applications", false)],
    label: "Business Talent Group (BTG)",
    home: "https://www.businesstalentgroup.com/",
    sourceIds: ["btg"],
    trackerIds: [],
    tier: 1,
    profilePages: [],
    programPages: [],
    notificationPages: [],
    // The talent portal, a single-page app titled "BTG Talent" (seen 2026-12-20).
    openProjectPages: [page("Open matches", "https://talent.businesstalentgroup.com/projects", false)],
    signInUrl: "https://talent.businesstalentgroup.com/",
    signInCheckedAt: "2026-12-20",
  },
  {
    id: "catalant",
    inboxVerification: { status: "unverified" },
    inboxPages: [page("My Inbox", "https://app.gocatalant.com/inbox", false), page("Messages", "https://app.gocatalant.com/messages", false)],
    label: "Catalant",
    home: "https://gocatalant.com/",
    sourceIds: ["catalant"],
    trackerIds: [],
    tier: 1,
    profilePages: [],
    programPages: [],
    notificationPages: [],
    openProjectPages: [page("Opportunities", "https://app.gocatalant.com/opportunities", false)],
    // The sign-in page offered "Continue with Google" on 2026-12-20.
    signInUrl: "https://app.gocatalant.com/c/_/auth/login/",
    signInCheckedAt: "2026-12-20",
    signInMethods: ["password", "google"],
    ssoIdps: ["google"],
  },
  {
    // Assumed to be getoperators.co (a fractional-executive bench, seen
    // 2026-12-20); unverified until the owner confirms the platform.
    id: "operators",
    inboxVerification: { status: "unverified" },
    inboxPages: [page("Messages", "https://getoperators.co/messages", false)],
    label: "Operators",
    home: "https://getoperators.co/",
    sourceIds: [],
    trackerIds: [],
    tier: 1,
    profilePages: [],
    programPages: [page("Join the bench", "https://getoperators.co/join", false)],
    notificationPages: [],
  },
  {
    id: "shiny",
    label: "Shiny",
    home: "https://useshiny.com/",
    sourceIds: ["shiny"],
    trackerIds: [],
    tier: 1,
    profilePages: [],
    programPages: [],
    notificationPages: [],
    openProjectPages: [page("Opportunities", "https://app.useshiny.com/", false)],
    signInUrl: "https://app.useshiny.com/sign-in/",
    signInCheckedAt: "2026-12-20",
  },
  {
    id: "micro1",
    inboxVerification: { status: "unverified" },
    inboxPages: [page("Messages", "https://www.micro1.ai/messages", false)],
    label: "micro1",
    home: "https://www.micro1.ai/",
    sourceIds: [],
    trackerIds: [],
    tier: 1,
    profilePages: [],
    programPages: [],
    notificationPages: [],
    // "High-paying Remote AI Training Jobs | micro1" (seen 2026-12-20).
    openProjectPages: [page("Jobs", "https://www.micro1.ai/jobs", true, "2026-12-20")],
  },
  {
    id: "contra",
    inboxVerification: { status: "unverified" },
    label: "Contra",
    home: "https://contra.com/",
    sourceIds: ["contra"],
    trackerIds: [],
    tier: 1,
    profilePages: [],
    programPages: [],
    notificationPages: [],
    inboxPages: [page("Inbox", "https://contra.com/inbox", false)],
    openProjectPages: [page("Opportunities", "https://contra.com/opportunities", false)],
    // /log-in answered 200 where /login is a 404 (2026-12-20).
    signInUrl: "https://contra.com/log-in",
    signInCheckedAt: "2026-12-20",
  },
  {
    id: "solace",
    label: "Solace",
    home: "https://hiresolace.com/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    // "Apply As A Fractional Executive" (seen 2026-12-20).
    programPages: [page("Apply as a fractional executive", "https://hiresolace.com/apply-as-a-fractional-executive-1", true, "2026-12-20")],
    notificationPages: [],
  },
  {
    id: "bluwave",
    label: "BluWave",
    home: "https://bluwave.net/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "chameleon",
    label: "Chameleon Collective",
    home: "https://www.chameleoncollective.com/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "cerius",
    label: "Cerius Executives",
    home: "https://ceriusexecutives.com/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    // The portal's own host is not known: EY's GigNow pages answered with an
    // error page and gignow.ey.com did not resolve on 2026-12-20.
    id: "ey-gignow",
    label: "EY GigNow",
    home: "https://www.ey.com/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "toptal",
    label: "Toptal",
    home: "https://www.toptal.com/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    programPages: [],
    notificationPages: [],
    // Behind Cloudflare (HTTP 403) on 2026-12-20; not seen.
    signInUrl: "https://www.toptal.com/users/login",
  },
  {
    id: "dialectica",
    label: "Dialectica",
    home: "https://www.dialectica.io/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    // begun.co did not answer on 2026-12-20 and begun.io is parked.
    id: "begun",
    label: "Begun",
    home: "https://begun.co/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
  {
    id: "interimexecs",
    label: "InterimExecs",
    home: "https://www.interimexecs.com/",
    sourceIds: [],
    trackerIds: [],
    tier: 2,
    profilePages: [],
    programPages: [],
    notificationPages: [],
  },
];

/** Verified means seen live, with the date it was seen; anything else is unverified. */
export type CatalogueVerification = { status: "verified"; checkedAt: string } | { status: "unverified" };

export function pageVerification(p: PlatformPage): CatalogueVerification {
  return p.confirmed && p.checkedAt ? { status: "verified", checkedAt: p.checkedAt } : { status: "unverified" };
}

/** An address or origin in the catalogue that was not seen live. */
export interface UnverifiedCatalogueEntry {
  platform: string;
  kind: "address" | "origin" | "sso-origin";
  /** The page label, "sign-in", or the IdP id for an sso-origin. */
  label: string;
  value: string;
}

const ADDRESS_GROUPS = ["profilePages", "inboxPages", "openProjectPages", "applicationPages", "programPages", "notificationPages"] as const;

/**
 * Every unverified address and origin of one platform: its pages, its
 * sign-in address, its origin allowlist, and the origins of the IdPs it
 * names. Unverified entries are allowed; `list_accounts` reports them.
 */
export function unverifiedEntries(p: PlatformDescriptor): UnverifiedCatalogueEntry[] {
  const out: UnverifiedCatalogueEntry[] = [];
  const seenUrls = new Set<string>();
  for (const group of ADDRESS_GROUPS) {
    for (const pg of p[group] ?? []) {
      if (seenUrls.has(pg.url)) continue;
      seenUrls.add(pg.url);
      if (pageVerification(pg).status === "unverified") out.push({ platform: p.id, kind: "address", label: pg.label, value: pg.url });
    }
  }
  if (p.signInUrl && !p.signInCheckedAt) out.push({ platform: p.id, kind: "address", label: "sign-in", value: p.signInUrl });
  for (const o of PLATFORM_ORIGINS[p.id] ?? []) {
    if (!o.verifiedAt) out.push({ platform: p.id, kind: "origin", label: "allowlist", value: o.origin });
  }
  for (const idp of p.ssoIdps ?? []) {
    for (const o of SSO_IDP_ORIGINS[idp] ?? []) {
      if (!o.verifiedAt) out.push({ platform: p.id, kind: "sso-origin", label: idp, value: o.origin });
    }
  }
  return out;
}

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
