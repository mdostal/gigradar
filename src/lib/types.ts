import type { ResumeChoice } from "./apply/resume-choice.js";
import type { RoleFamily } from "./apply/role-families.js";
import type { DraftGrounding } from "./content/review.js";
import type { ContentConfig } from "./content/schema.js";
import type { ACCOUNT_SIGN_IN_METHODS } from "./accounts/sign-in.js";
// Core domain types for gigradar. One place; everything imports from here.

/** Who you are and what you're looking for — the user's config. */
export interface Profile {
  /** Display name / owner (never required to be real for OSS users). */
  name: string;
  /** Roles you present as, in priority order. Used for fit-matching. */
  roles: string[]; // e.g. ["Fractional CTO", "Principal Architect", "AI Engineering Advisor"]
  /** Free-text skills / keywords that signal fit. */
  skills: string[];
  /** Where you can work from (timezone the sources are matched against). */
  timezone: string; // IANA, e.g. "America/Chicago"
  /** Home location, optional — used only if a source scores distance. */
  homeBase?: { zip?: string; city: string; lat: number; lng: number };
}

/**
 * The engagement types a Gig can be, or a user can declare acceptable.
 * "contract-to-hire" is deliberately its own value, not folded into
 * "contract" — a user who wants pure contract work but not a CTH pipeline
 * (or vice versa) needs to be able to say so distinctly, same as this
 * project's pre-existing (now-superseded) `allowContractToHire` flag did.
 */
export type EngagementType = "contract" | "fractional" | "contract-to-hire" | "full-time";

/**
 * One named rate/hours threshold for a set of engagement types — e.g.
 * "Fractional/contract" at $250/hr, or "Full-time (700k+)" at $700,000/yr.
 * `Needs.engagementProfiles` is a LIST of these (a user can have several:
 * different roles, different minimum bars for different engagement types)
 * — every profile whose `types` covers a gig's engagement type is checked,
 * and a gig can clear more than one (matching/gate.ts's gate() reports
 * every profile id a gig matched under, not just the first).
 *
 * `maxHours`/`maxHoursAtHighRate` only apply when `rateUnit === "hour"` — a
 * salaried/`"year"` profile has no weekly-hours concept in this schema
 * (full-time roles aren't gated on hours/week here).
 */
export interface EngagementProfile {
  /** Stable slug, e.g. "fractional-contract" — referenced by Gig.matchedProfileIds, never re-derived from label (which the user can freely rename). */
  id: string;
  /** User-facing name shown in match reasons/dashboard, e.g. "Fractional/contract". */
  label: string;
  /** Which engagement type(s) this profile covers. Usually one; contract+fractional commonly share a profile since they're priced the same way. */
  types: EngagementType[];
  minRate: number;
  /** Private minimum acceptable posted ceiling, in this profile’s rate unit. */
  privateFloor?: number;
  /** Outbound ask when the posting gives no usable ceiling. */
  askRate?: number;
  /** A higher rate that unlocks more weekly hours (see maxHoursAtHighRate) — only meaningful when rateUnit is "hour". */
  highRate: number;
  /**
   * Weekly-hours caps — REQUIRED when `rateUnit === "hour"`, omitted when
   * `rateUnit === "year"` (a salaried profile has no weekly-hours concept
   * in this schema). config/schema.ts's EngagementProfileSchema enforces
   * this conditional requirement at validation time via `.refine()`.
   */
  maxHours?: number;
  maxHoursAtHighRate?: number;
  /** "hour" for contract/fractional/contract-to-hire work; "year" for full-time (total annual compensation). */
  rateUnit: "hour" | "year";
}

/** Your hard constraints — the GO/NO-GO gate is built from these. */
export interface Needs {
  /**
   * Ranked (display-order, not priority-order — see gate.ts, EVERY matching
   * profile is checked, not just the first) list of accepted
   * engagement-type + rate combinations. At least one profile is required —
   * this is the gate's rate/hours/engagement-type hard constraint set,
   * superseding the old flat `minRate`/`highRate`/`maxHours`/
   * `maxHoursAtHighRate`/`allowContractToHire` fields. A config.json still
   * using that old flat shape is migrated on read into a single default
   * profile (see config/load.ts's migrateNeedsEngagementProfiles()).
   */
  engagementProfiles: EngagementProfile[];
  freshStageOnly: boolean;    // reject stale / already-proposed listings
  remoteOnly: boolean;
  /**
   * Regions you can work from or for, as the boards write them ("USA",
   * "United States", "Canada"). Matched case-insensitively against a gig's
   * `location` as whole words. A gig whose stated location names none of
   * them fails the gate; a gig with no stated location, or one that only
   * says "Remote" / "Anywhere" / "Worldwide" / "3 Locations", passes. A US
   * name ("USA", "United States", "US") also covers the other US spellings,
   * the states by name ("Tallahassee, Florida") and "City, ST" state codes
   * ("Santa Clara, CA"); every other region matches only as written, so
   * list the countries or cities your boards use. Unset or empty turns the
   * rule off.
   */
  locations?: string[];
  /**
   * How far from `Profile.homeBase` (in miles) an on-site or hybrid gig may
   * be. The gate's `distance` rule (matching/gate.ts) measures the
   * great-circle distance from the home base to the gig's `geo`. Remote gigs
   * and gigs without coordinates always pass with an info reason, so the
   * rule never drops a gig it cannot measure. Unset turns the rule off.
   */
  radiusMiles?: number;
}

/** GREEN/YELLOW/RED role-area classification — see matching/tiering.ts. */
export type Tier = "green" | "yellow" | "red";

/**
 * rate-band-match-quality epic — see matching/match-band.ts's
 * `computeMatchBand()` for the full contract. Orthogonal to `Tier` above:
 * `Tier` is a keyword/role-type signal, this is a rate-distance signal.
 */
export type MatchBand = "in-band" | "near-band" | "out-of-band";

/**
 * User-supplied keyword sets for the role-area GREEN/YELLOW/RED classifier
 * (see matching/tiering.ts). The core ships with zero keywords in it — every
 * string here is something the user configures for themselves. Hardcoding
 * any specific person's job titles/keywords in src/lib would violate this
 * repo's core/user-layer boundary (docs/ARCHITECTURE.md).
 *
 * There is deliberately no keyword list for "yellow": yellow is the
 * unmatched fallback tier ("surface it, worth a look"), never something you
 * opt into or a hard reject — see tiering.ts's precedence order.
 */
export interface RoleAreaConfig {
  /**
   * Unambiguous title matches — "this IS my target role" (e.g. a user's
   * exact job-title synonyms). Checked against the gig TITLE only. Wins over
   * everything else, including a redKeywords hit in that same title.
   */
  coreTitles: string[];
  /** Broader green-signal keywords, checked against title+description, only once coreTitles/redKeywords have both missed. */
  keywords: string[];
  /** Title-only "definitely not this" signals (e.g. adjacent-but-wrong roles/domains). Only a hard stop when no coreTitles match. */
  redKeywords: string[];
}

/**
 * customizable-tier-scoring epic. HOW a group's GREEN/YELLOW/RED tier gets
 * computed — an alternative to (never a change to) `tier()`'s existing
 * keyword classifier (matching/tiering.ts, UNCHANGED). Omitted on
 * `GroupConfig` means `{kind:"keyword"}`, byte-identical to every install
 * before this field existed — the owner's own words, 2026-09-02: "keep it
 * green for now" (don't disturb existing tiering) "but that needs to be a
 * score" (make GREEN/YELLOW/RED customizable off the real, already-
 * computed `MatchResult.score`, not just keywords).
 *
 * - `"keyword"`: today's classifier, unchanged (matching/tiering.ts's
 *   coreTitles/redKeywords/keywords precedence).
 * - `"score-threshold"`: a gig's own `score` (0-1, matching/gate.ts's
 *   scoreOf() — rate/fit/hours/freshness composite) is compared directly
 *   against two fixed cutoffs. `green`/`yellow` are each in [0,1];
 *   `green` must be >= `yellow` (config/schema.ts's `.refine()` enforces
 *   this — a lower green cutoff than yellow would make green unreachable
 *   before yellow, a config the UI should never accept).
 * - `"percentile"`: a gig's score is ranked against the CURRENT population
 *   of other tracked gigs' scores for this SAME group (only `status:
 *   "new"` gigs — "how does this compare to what I still need to decide
 *   on," not every gig ever seen). `greenPercentile`/`yellowPercentile`
 *   are each in [0,100] (e.g. `greenPercentile: 80` means "top 20% of
 *   current scores for this group is green"); `greenPercentile` must be
 *   >= `yellowPercentile`. The population is a snapshot taken once per
 *   scan cycle (matching/group-match.ts's `matchGroups()` stays a PURE
 *   function — the population is fetched by the caller, `apply/
 *   runner.ts`, via `store/gigs.ts`'s `listGroupScores()`, and passed in
 *   — never a DB read inside the matching pipeline itself), so ranking is
 *   necessarily approximate on a nearly-empty group and self-improves as
 *   more gigs accumulate real scores.
 */
export type TierScoringMode =
  | { kind: "keyword" }
  | { kind: "score-threshold"; green: number; yellow: number }
  | { kind: "percentile"; greenPercentile: number; yellowPercentile: number };

/**
 * resume-store-multi-resume-and-tailoring story (usability-and-
 * completeness-audit epic). One stored, encrypted-at-rest resume file --
 * `ApplyProfileConfig.resumes` is a LIST of these, replacing the old
 * single fixed `resumePath` field (a pre-existing single-resume
 * config.json migrates its one resume into a one-entry list on read, see
 * `config/load.ts`'s `migrateApplyProfileResumes()`). `id` is a stable,
 * generated slug (see `documents/resume-store.ts`'s `newResumeId()`) --
 * referenced by `DraftContent.resumeId` and by the chat co-pilot's
 * `propose_resume_review` tool, never re-derived from `label` (which the
 * user can freely rename). `path` points at that resume's OWN encrypted
 * file (`documents/resume-store.ts`'s `saveResume()`/`loadResume()`) --
 * same "path in config, real bytes on disk" convention `resumePath` used,
 * just one per resume instead of one total.
 */
export interface ResumeRecord {
  id: string;
  /** User-facing name, e.g. "CTO resume" or "SWE resume (2026)" -- defaults to the uploaded filename when the user doesn't rename it. */
  label: string;
  path: string;
  /** ISO datetime this resume was uploaded/added. */
  uploadedAt: string;
}

/**
 * PANT-1840: one role-to-resume rule. `applyProfile.resumeRules` is an
 * ORDERED list and the first rule that matches a gig wins -- the same
 * "first match, in declared order" precedence tiering and rank buckets use.
 * A rule matches when `pattern` (a case-insensitive regular expression)
 * matches the gig title, or when any of `keywords` appears as a whole word
 * in the title or description. At least one of the two is required (the
 * config schema enforces it). See `apply/resume-choice.ts`.
 */
export interface ResumeRule {
  /** Case-insensitive regular expression tested against the gig title. */
  pattern?: string;
  /** Whole words/phrases, case-insensitive, looked for in the title and the description. */
  keywords?: string[];
  /** PANT-3062: a built-in role family (apply/role-families.ts) the gig title belongs to, e.g. "teaching". */
  roleFamily?: RoleFamily;
  /** The `ResumeRecord.id` to use when this rule matches. */
  resumeId: string;
  /** Optional note shown in the reason ("AI roles get the agentic resume"). */
  note?: string;
}

/**
 * Apply-specific fields a real application form needs that `Profile`
 * doesn't hold today — email, phone, LinkedIn, a short headline/bio, and a
 * single rate figure to anchor when a form asks for one. Optional on
 * `Config` (see below): omitted means "not configured yet," the same valid,
 * do-nothing default `roleArea`/`schedule` already establish — never an
 * error. See `apply/draft.ts`'s `generateDraft()` and
 * `apply/runner.ts`'s `stageApplication()`, which throws a specific error
 * when this is unset rather than attempting a degraded draft.
 */
export interface SchedulingPolicy {
  mode?: "manual" | "on-approval" | "auto";
  autoSenders?: string[];
  autoStages?: string[];
  /** Stops builds that don't know outreach approval. Kept by saveConfig(), never set by hand. */
  outreachApproval?: true;
}

/**
 * Outreach goes out only after the owner approved that exact text with a
 * passkey, through Votum (PANT-3743, docs/outreach-approval.md). Omitted or
 * `enabled: false` => nothing changes. Paths, never a token value.
 */
export interface OutreachApprovalConfig {
  enabled: boolean;
  /** The approver, spelled exactly as in Votum's policy. */
  person: string;
  /** The person's seat in that policy. Default "owner". */
  seat?: string;
  /** Votum's Unix socket. */
  socket: string;
  /** A file (mode 0600) with a Votum token of the scope `opener`. */
  openerFile: string;
  /** Contracts go to DocuSeal without the owner's approval. Omitted => they are refused while approval is on. */
  contractsWithoutApproval?: boolean;
}

/** The kinds of assessment an `AssessmentPolicy` can accept (PANT-1966); values in src/lib/assessments/kinds.ts. */
export type AssessmentKind = "algorithmic" | "multiple-choice" | "take-home" | "system-design" | "recorded-interview";

/**
 * The owner's rules for which assessments are worth taking (PANT-1966), see
 * src/lib/assessments/policy.ts. Omitted => every invite is "ask". A case
 * the rules do not settle (unknown kind or length) is also "ask".
 */
export interface AssessmentPolicy {
  /** Longest acceptable test, in minutes (time cap, else stated typical time). */
  maxMinutes?: number;
  /** Kinds worth taking. Omitted => kind alone never declines. */
  acceptedKinds?: AssessmentKind[];
  /** Decline a test sent before any human conversation on the application. */
  requireConversationFirst?: boolean;
  /** Any one of these makes a test worth taking whatever its kind or length. */
  exceptions?: {
    /** The role is research (title says research or scientist). */
    researchRoles?: boolean;
    /** The role's posting names the skills or languages the test covers. */
    usesTestedSkills?: boolean;
    /** Posted pay at or above this hourly rate. */
    minHourlyRate?: number;
    /** Posted pay at or above this annual figure. */
    minAnnualPay?: number;
    /** Words in the role's title or posting the owner is interested in. */
    interestTags?: string[];
    /** Named companies, matched case-insensitively. */
    companies?: string[];
  };
  /** Only weekday windows: a deadline or window that falls over a weekend is declined. */
  weekdaysOnly?: boolean;
  /** What the drafted reply to a weekend window does. Default "ask-weekday". */
  weekendReply?: "ask-weekday" | "withdraw";
  /** Alternatives the decline reply offers, in order. Default: walkthrough, system design. */
  alternatives?: ("walkthrough" | "system-design" | "paid-trial")[];
}

export interface ApplyProfileConfig {
  genericClosers?: string[];
  bookingUrl?: string;
  meetingBookingUrls?: Record<string, string>;
  proposedMeetingTimes?: string[];
  email: string;
  phone?: string;
  linkedInUrl?: string;
  headline?: string;
  /** PANT-2816: `static` keeps `headline` on every tailored resume; `aligned` (the default) lets a career title from the graph that fits the listing better replace it. */
  headlineMode?: "static" | "aligned";
  bio?: string;
  /** The single number to anchor when a form asks for a rate. */
  rateAnchor?: number;
  /**
   * resume-store-multi-resume-and-tailoring story: every stored resume,
   * keyed/versioned rather than the old single fixed `resumePath` (now
   * removed from this interface -- see `ResumeRecord`'s own doc comment
   * for the migration path). Omitted/empty = no resume on file, not an
   * error, same as the old field's semantics. Callers that need "the"
   * resume for a request with no explicit selection (e.g. a draft with no
   * `resumeId` chosen yet) use `documents/resume-store.ts`'s
   * `pickResume(resumes, resumeId)`, which falls back to the first entry
   * -- preserving today's single-resume behavior byte-for-byte for an
   * install that only ever has one.
   */
  resumes?: ResumeRecord[];
  /** PANT-1840: ordered role-to-resume rules, first match wins. See `ResumeRule`. */
  resumeRules?: ResumeRule[];
  /** PANT-1840: the resume used when no rule matches. Omitted with more than one resume stored means "no resume chosen" for an unmatched gig, never a silent pick. */
  defaultResumeId?: string;
  /** career-documents epic, persisted-links story: portfolio/GitHub/personal-site links -- generalizes linkedInUrl (kept unchanged) into a real list. Read by buildApplicantDataBlock() so every LLM call site (generateDraft, generatePrepPacket) picks it up automatically. */
  links?: string[];
  /**
   * PANT-2813: send a resume tailored to the listing from the career graph
   * (documents/tailored-resume.ts) when the apply loop runs. Off unless
   * `enabled`. Only for a gig whose description has at least
   * `minDescriptionChars` (default 200) and no per-gig resume pick; a
   * tailored resume that does not pass the grounding gate falls back to the
   * stored resume choice. `apply.tailorResumePerApplication`, when set, wins
   * over `enabled`; the other two fields apply either way.
   */
  tailoring?: ResumeTailoringConfig;
}

export interface ResumeTailoringConfig {
  enabled: boolean;
  minDescriptionChars?: number;
  template?: "classic" | "compact";
}

/** A source the user has enabled (a job platform / board / feed). */
export interface SourceConfig {
  /** Fallback for priority evaluation only. */
  assumeEngagementType?: EngagementType;
  id: string;                 // matches a registered Source.id, OR any user-chosen id when kind is set
  enabled: boolean;
  /**
   * llm-custom-sources epic: when set to `"custom-llm"`, `id` is NOT looked
   * up in the static `registerSource()` registry at all — `runner.ts`
   * routes it to the single generic `customLlmSource` (src/lib/sources/
   * custom-llm-source.ts) instead, which reads everything it needs
   * (`settings.url`, `settings.hint`, etc.) from THIS config entry. Absent
   * (every hand-written adapter) is today's behavior, byte-identical.
   *
   * `"gmail-digest"` (email-digest-ingestion epic): same fallback-routing
   * mechanism, extended a second time — routes to `gmailDigestSource`
   * (src/lib/sources/gmail-digest-source.ts) instead.
   *
   * `"imap-mailbox"` (#294): a mailbox read over IMAP with an app password,
   * for providers and people without an OAuth client. It is a mailbox only:
   * the scan never asks it for gigs, the inbox sweep reads it
   * (src/lib/inbox/imap-sweep.ts). Settings: `imapHost`, `imapPort`
   * (default 993), `imapUser`, and `imapPassword`, which must be an
   * `"env:VAR"` or `"portunus:name"` reference.
   *
   * `"workday"` (#563): a Workday career site, routed to
   * `workdaySourceFor()` (src/lib/sources/workday-source.ts). Settings:
   * `host` (`<tenant>.wdN.myworkdayjobs.com`, or `wdN.myworkdaysite.com`
   * with `tenant`), `site`, and optionally `searchText` and `appliedFacets`.
   */
  kind?: "custom-llm" | "gmail-digest" | "imap-mailbox" | "workday";
  /** Opaque per-source settings (session cookie ref, query, etc.). Never store raw secrets here in OSS — reference an env/keychain entry. */
  settings?: Record<string, unknown>;
  /**
   * multi-group-architecture epic: which group(s) this source's gigs get
   * evaluated against. Omitted (the default) means EVERY group — a
   * source is shared across every search unless deliberately scoped down
   * (e.g. a drone-parts-specific board that obviously shouldn't be
   * evaluated against a "fractional CTO" group's criteria at all).
   */
  groupIds?: string[];
  /**
   * platform-aware-application-drafting epic. Overrides the registered
   * `Source.applicationFormat` default (if any) for this specific source
   * instance — the one place a user/preset controls draft tone for a
   * `custom-llm`/`gmail-digest` source, which has no static `Source`
   * object of its own to hang a default on. Omitted means "use the
   * registered Source's own default, or 'cover-letter' if neither is
   * set" — see `apply/draft.ts`'s `resolveApplicationFormat()`.
   */
  applicationFormat?: DraftFormat;
}

/**
 * One named "search" — its own accept-criteria (`needs`) and role-area
 * classifier (`roleArea`), evaluated independently. multi-group-
 * architecture epic — owner's own words, 2026-09-01: "I could do a
 * software engineer full time role separately from the fractional CTO
 * role separately from a drone photographer role... it can cross over
 * and be in multiple lists but still if we apply, we only apply to the
 * singular gig ONCE." A gig can clear zero, one, or several groups at
 * once (see `matching/group-match.ts`'s `matchGroups()`) — a group never
 * OWNS a gig, the same way an `EngagementProfile` never owns one today
 * (`Gig.matchedProfileIds` already allows several). `Config.groups`
 * replaces this interface's own pre-multi-group flat `needs`/`roleArea`
 * fields — see `config/load.ts`'s `migrateFlatNeedsRoleAreaToGroups()`
 * for how an existing single-search config.json upgrades transparently.
 */
export interface GroupConfig {
  /** Stable slug, e.g. "default-search-1" — referenced by Gig.matchedGroupIds/matchedGroupTiers, never re-derived from label (which the user can freely rename). */
  id: string;
  /** User-facing name shown in the dashboard/config UI, e.g. "Fractional CTO Search". */
  label: string;
  needs: Needs;
  /** Optional, same do-nothing-default semantics as the old Config.roleArea: omitted => every gig tiers "yellow" for this group. */
  roleArea?: RoleAreaConfig;
  /**
   * ai-match-verification epic. Opt-in, off by default (keyword-only
   * heuristic matching, byte-identical to before this field existed):
   * when true, every gig this group's heuristic gate/tier already matched
   * gets a SECOND, LLM-driven check (`matching/ai-verify.ts`'s
   * `verifyGroupMatch()`) — a real semantic read on whether the gig's
   * actual ROLE TYPE fits this group's intent, catching cases keyword
   * matching can't (e.g. "Interim Finance Director" matching on the
   * generic word "interim" despite being nowhere near an engineering
   * role). Only runs for gigs that ALREADY heuristically matched this
   * group — never a replacement for the gate, never spent on gigs that
   * already failed it. A gig the AI does NOT confirm is removed from this
   * group's `Gig.matchedGroupIds` for THIS group only; the verdict and
   * reason are always recorded on `Gig.aiFlags[group.id]`, confirmed or
   * not, so nothing is silently dropped without a trace. Requires a
   * resolved LLM credential at scan time (same `resolveLlmCredential()`
   * every other LLM call site uses) — silently skipped (heuristic result
   * stands, no `aiFlags` entry) for a cycle with none, same graceful-
   * degradation posture as `Config.autoDraftOnScan`.
   */
  aiVerify?: boolean;
  /**
   * customizable-tier-scoring epic. Omitted means `{kind:"keyword"}` —
   * byte-identical to every install before this field existed. See
   * `TierScoringMode`'s own doc comment above for the full contract.
   */
  tierScoring?: TierScoringMode;
  /**
   * rate-band-match-quality epic. Owner's own explicit directive after a
   * live incident (real $50-60/hr and $86k-225k/yr listings tiering
   * GREEN despite failing every rate floor): "make EVERY FUCKING VARIABLE
   * TOGGLEABLE IN SETTINGS in an advanced piece." Omitted means the
   * documented defaults (15% near-band tolerance, hide-out-of-band ON) —
   * same "omission is a meaningful, valid do-nothing default" pattern
   * every other optional field on this interface already uses. See
   * matching/match-band.ts's own header comment for what these values
   * feed into.
   */
  matchQuality?: MatchQualityConfig;
  /**
   * rank-buckets epic. Supersedes the long-blocked new-tier-ranking-
   * buckets story. Owner's own explicit directive: "we were supposed to
   * have simple rules set anyways, maintain that, then add in the AI
   * suggested on top -- this should be both." An ORDERED list — a gig is
   * assigned to the FIRST bucket (in this list's own order) whose rule it
   * satisfies, same "first match wins, in declared order" precedence
   * tiering.ts's tier() already uses. Omitted means no rank-bucket UI or
   * behavior at all for this group — same do-nothing-default convention
   * every other optional Config field uses. Bucket labels are entirely
   * owner-named per group (confirmed) — two groups' bucket lists never
   * need to match or mean the same thing.
   */
  rankBuckets?: RankBucketRule[];
  /**
   * rank-buckets epic. Opt-in AI-suggested overlay on top of the
   * rule-based assignment above — same opt-in-per-group convention as
   * `aiVerify`. Omitted/false means zero LLM calls for this group's
   * rank-bucket assignment, byte-identical to before this field existed.
   */
  rankBucketAiOverlay?: boolean;
  /**
   * adjacent-role-fit epic (PANT-4309, #778). When enabled, this group's
   * keyword tier is replaced by a decision on the listing's duties matched
   * against the owner's career graph: the title only breaks a tie. Omitted
   * or `enabled: false` leaves every result as before. See
   * matching/duty-fit.ts.
   */
  dutyFit?: DutyFitConfig;
}

/** One owner-named job function, matched by literal phrases in a listing's description. */
export interface DutyFunction {
  label: string;
  phrases: string[];
  /** The owner does not take jobs whose main duty is this function. */
  exclude?: boolean;
}

/** See `GroupConfig.dutyFit` and matching/duty-fit.ts. Every number has a documented default. */
export interface DutyFitConfig {
  enabled: boolean;
  /** Owner-named functions, to tell what a job mostly is and which main duties exclude it. */
  functions?: DutyFunction[];
  /** Share of requirements on record (adjacent counts half) at or above which the tier is green. Default 0.6. */
  passShare?: number;
  /** Share below which the listing is held back (red). Default 0.3. */
  holdShare?: number;
  /** Fewer requirements than this found in the description is too little to judge. Default 2. */
  minRequirements?: number;
  /** A description shorter than this counts as not read yet. Default 300. */
  minDescriptionChars?: number;
}

/** See `GroupConfig.matchQuality`'s own doc comment for the full contract. */
export interface MatchQualityConfig {
  nearBandTolerancePct?: number;
  hideOutOfBandByDefault?: boolean;
}

/**
 * rank-buckets epic. One owner-named bucket's simple, structured rule —
 * reuses the same two criteria primitives `EngagementProfile` (rate) and
 * `RoleAreaConfig` (keywords) already use elsewhere in this codebase,
 * deliberately not a new rule language. All criteria fields are
 * optional, but a rule with NONE of them set matches nothing (never a
 * silent catch-all) — see `matching/rank-bucket.ts`'s own header comment
 * for the full evaluation contract. When more than one criterion is set
 * on the same rule, ALL of them must match (AND within one rule), same
 * "every configured check must pass" convention `gate.ts` already uses.
 */
export interface RankBucketRule {
  label: string;
  /** Optional plain-English description, read by the AI overlay (rank-bucket-ai-overlay story) when it's on — never evaluated by the deterministic rule matcher itself. */
  description?: string;
  minRate?: number;
  maxRate?: number;
  keywords?: string[];
}

/**
 * rank-buckets epic. One group's rank-bucket verdict for one gig — mirrors
 * `Gig.aiFlags`'s own per-group `Record<groupId, ...>` shape. `source:
 * "rule"` results are `confirmed: true` automatically (a deterministic
 * rule match needs no owner confirmation); `source: "ai"` results start
 * `confirmed: false` until the owner acts via the real confirm/override
 * control (rank-bucket-filter-and-confirm-everywhere story) — the AI's
 * suggestion never silently overwrites the rule-based result. `source:
 * "manual"` is stamped ONLY by that confirm/override action itself —
 * by definition the owner directly acting, always `confirmed: true`.
 */
export interface RankBucketAssignment {
  bucket: string | null;
  source: "rule" | "ai" | "manual";
  confirmed: boolean;
  reason?: string;
}

/** Full user configuration. Lives in the user's own storage, never in the repo. */
/**
 * Pay and availability for applications, in USD. The asks are what gets
 * quoted when a form or posting asks. The floors are private: they only
 * decide whether a gig is worth drafting for, and are never written into a
 * prompt, a draft, a form answer or a message.
 */
export interface ApplicationTerms {
  hourlyAsk: number;
  /** Private. A filter only. */
  hourlyFloor: number;
  /** Private. A filter only. */
  annualFloor: number;
  /** Salary to quote for a full-time role with no posted range. Omitted: no figure is quoted. */
  annualAsk?: number;
  availableWeeklyHours: number;
}

/**
 * The owner's additions to the history import's mail rules
 * (`historyMailOptions()` in `src/lib/history/importers.ts`).
 */
export interface HistoryImportConfig {
  /**
   * More senders read as a board, ATS or relay. A domain with a dot matches
   * it and its subdomains; one without a dot matches that label in any
   * domain. A `relay` forwards employers' replies to applications it made.
   */
  mailPlatforms?: { platform: string; domains: string[]; relay?: boolean }[];
  /** More noise: regular expressions (case-insensitive) tested on the sender and subject; a match is skipped. */
  noisePatterns?: string[];
}

/**
 * The owner's own company lists for the Market Forensics report
 * (src/lib/store/market-forensics.ts). Empty by default: the core labels
 * no company. Names match whole company names (case, punctuation and legal
 * suffix aside), never substrings, so "Acme" does not label "Acme Life".
 */
export interface MarketForensicsConfig {
  /** Talent-pool / platform-harvester brands. */
  platformHarvesters?: string[];
  /** Job aggregators that relist other employers' roles. */
  aggregators?: string[];
  /** Staffing agencies; their roles are left out of the repost ranking. */
  staffingAgencies?: string[];
}

export interface Config {
  applicationAnalytics?: { minimumApplications: number };
  /**
   * The In person tab (#727): the owner's area and the cities they travel
   * to (matched as words against an event's place), the topics they go
   * for, and how many events a month they aim for. All optional.
   */
  inPerson?: { area?: string; travelCities?: string[]; topics?: string[]; eventsPerMonth?: number };
  /**
   * More names and hosts for platforms, keyed by platform id (PANT-3110):
   * how this owner's application channels spell a board the registry does
   * not know by that name. Used when tagging an application's discovery
   * board and apply platforms; an id the registry lacks is a board too.
   */
  platformAliases?: Record<string, { aliases?: string[]; hosts?: string[] }>;
  marketForensics?: MarketForensicsConfig;
  content?: ContentConfig;
  /** Optional application compensation and availability preferences in USD. */
  applicationTerms?: ApplicationTerms;
  profile: Profile;
  sources: SourceConfig[];
  /**
   * At least one group is always required — there is no valid "zero
   * groups" state (mirrors `Needs.engagementProfiles`'s own existing
   * `.min(1)` precedent; a gig that can never match anything is a worse
   * silent-failure mode than requiring at least one, even
   * do-nothing-configured, group to exist).
   */
  groups: GroupConfig[];
  /** Cron cadence, e.g. "0 9 * * *" (daily 9am). */
  schedule?: string;
  weeklyReview?: {
    day: "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday";
    time: string;
    cdpUrl?: string;
  };
  /**
   * #661 board care: a staggered weekly check of every account in the
   * registry, on unless `enabled: false`. Each account gets one of `days`
   * (Monday to Friday by default), spread evenly with at most `dailyMax`
   * (3) a day; `sites` lets the owner move, pause or skip a site on a date.
   * `fixPolicy.confirmedFacts: "apply"` lets an agent apply plain facts the
   * owner confirmed (`facts`, the home base city, the stored resumes)
   * without asking; everything else waits for approval. `freeOnly` keeps
   * paid upgrades out of the suggested actions. `retiredResumes` lists
   * resume titles that must not stay on a board.
   */
  boardCare?: {
    enabled?: boolean;
    days?: ("monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday")[];
    dailyMax?: number;
    sites?: Record<string, { day?: "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday" | "sunday"; paused?: boolean; skip?: string[] }>;
    fixPolicy?: { confirmedFacts?: "apply" | "approve" };
    freeOnly?: boolean;
    facts?: { location?: string; availability?: string };
    retiredResumes?: string[];
  };
  /**
   * Optional apply-specific profile fields (email/phone/LinkedIn/headline/
   * bio/rate anchor) `generateDraft()` needs to fill a real application.
   * Omitted => `stageApplication()` throws, pointing the user at /config,
   * rather than drafting with garbled/missing contact fields — see
   * `ApplyProfileConfig`'s own doc comment.
   */
  applyProfile?: ApplyProfileConfig;
  /**
   * Opt-in: when true, each scheduled scan cycle (src/scheduler/index.ts's
   * runCycle()) auto-generates a real draft (stageApplication(), unmodified)
   * for new green-tier matches — capped at 5/cycle, skipping any gig that
   * already has a draft (any status), and skipping entirely for the cycle
   * (with one clear log line, not per-gig spam) if ANTHROPIC_API_KEY or
   * applyProfile isn't configured. Omitted/false => no behavior change from
   * before this flag existed — same "omission is a meaningful, valid
   * do-nothing default" pattern as roleArea/schedule/applyProfile above.
   * This flag only drafts; whether a draft is then submitted is
   * `submitPolicy` below — see
   * .pHive/epics/auto-draft-on-scan/docs/design-discussion.md.
   */
  autoDraftOnScan?: boolean;
  /**
   * Opt-in: when true, each scheduled scan cycle that finds one or more
   * BRAND-NEW (never seen before this cycle) green-tier matches fires one
   * best-effort desktop notification summarizing them (see
   * src/lib/notify/desktop.ts) — never per-gig spam, never more than one
   * notification per cycle. A notification failure (unsupported platform,
   * missing OS notification tool) is logged and swallowed, never breaks the
   * scan. Omitted/false => no behavior change from before this flag
   * existed — same "omission is a meaningful, valid do-nothing default"
   * pattern as autoDraftOnScan above.
   */
  notifyOnGreenMatch?: boolean;
  trackerStaleAfterHours?: number;
  applicationDue?: {
    /** Days without movement. Zero disables the corresponding rule. */
    nudgeAfterDays?: number;
    ghostAfterDays?: number;
    /**
     * Close (stage `expired`) an application whose posting closed. Omitted
     * => false: once applied, a closed posting does not change the stage.
     * When true, each closure closes it once; a writer that moves it back
     * afterwards is not overridden.
     */
    closeWhenPostingCloses?: boolean;
    /**
     * Days after which an assessment invite with no deadline leaves the due
     * list as expired (PANT-3179); one with a deadline expires when it
     * passes. Omitted => 14. Zero keeps undated invites.
     */
    assessmentExpireAfterDays?: number;
  };
  /**
   * The daily brief (PANT-1910): per line of work (config group), the best
   * new opportunities of the day. Every field is optional; omitted => the
   * defaults in src/lib/daily/settings.ts.
   */
  dailyBrief?: {
    /** How many opportunities each line's brief lists. Default 10. */
    size?: number;
    /** How many times a day the brief is rebuilt (1 to 4). Default 4: once overnight, then every six hours. */
    refreshesPerDay?: number;
    /** How much pay, fit and closing date each count in the ranking. Relative; they need not sum to 1. */
    weights?: { pay?: number; fit?: number; closing?: number };
    /** A listing closing within this many days ranks higher the sooner it closes. Default 14. */
    closingWindowDays?: number;
    /** When a day has fewer new opportunities than `size`, still-new ones first seen within this many days fill the list. Default 7; 0 turns it off. */
    carryOverDays?: number;
  };
  /**
   * Opt-in: when true, marking a gig "applied" (the dashboard's former
   * status-change action, removed in PANT-3100; nothing triggers it now) best-effort auto-generates and persists its
   * interview prep packet (generatePrepPacket()/saveInterviewPrep(), same
   * call the dashboard's own "Generate prep packet" button makes) if one
   * doesn't already exist — never regenerates an existing one, never blocks
   * or fails the status change itself if generation errors (missing API
   * key, LLM failure): the failure is swallowed, same "best-effort,
   * status-change-is-the-one-thing-that-must-succeed" discipline as
   * notifyOnGreenMatch's own notification-failure handling above.
   * Omitted/false => no behavior change from before this flag existed —
   * same "meaningful, valid do-nothing default" pattern as
   * autoDraftOnScan/notifyOnGreenMatch. Owner's own words: "when the
   * research and that happens can be manually or automated (make it a
   * configuration so we can change in settings)" — "research" here is this
   * prep packet (fit/gap analysis, predicted questions, ATS check), the
   * one piece of per-gig "figure out what I'm getting into" work this
   * codebase does; dashboard-redesign story, product-review-followups epic.
   */
  autoPrepOnApply?: boolean;
  /**
   * Extra reason chips for the MCP Apps' Ignore strip, shown after the
   * core generic presets (src/mcp/apps/views.ts). Each 1-80 characters, at
   * most 20. Ignoring a gig through the status tools needs a reason; these
   * are the owner's own common ones, so they live in config, not core.
   */
  ignoreReasons?: string[];
  /**
   * Opt-in, per-`(sourceId, tier)` real submission automation
   * (graduated-auto-fire-trust epic) — see `src/lib/apply/autofire.ts`'s
   * `evaluateAutoFire()`. Omitted => auto-fire never runs for anything, the
   * correct do-nothing default, same pattern as `autoDraftOnScan`/
   * `notifyOnGreenMatch` above. `killSwitch: true` stops EVERY pair
   * unconditionally, checked before any per-pair rule is even loaded --
   * the fast "turn it all off" path.
   */
  autoFire?: {
    killSwitch?: boolean;
    /**
     * Who last changed `killSwitch`, and when. An agent (MCP) may only turn
     * the switch ON; clearing it is owner-only (the dashboard), so a cleared
     * switch always carries `"owner"` here.
     */
    killSwitchSetBy?: KillSwitchActor;
    killSwitchSetAt?: string;
    rules: AutoFireRuleConfig[];
  };
  outbound?: { asciiOnlyDomains?: string[] };
  /**
   * so-07 (Sosia's twin-of-its-own epic): ask Sosia about every requirement
   * a staged draft matched and log where it differs from GigRadar's own
   * answer (`src/lib/sosia/compare.ts`). The draft never changes. Absent or
   * `enabled: false` changes nothing.
   */
  sosia?: SosiaConfig;
  /**
   * The history import's mail rules (#442, `src/lib/history/`). Both lists
   * add to the built-in ones; see `HistoryImportConfig`.
   */
  historyImport?: HistoryImportConfig;
  /**
   * The owner's submit policy: who decides when an application is actually
   * sent. See `SubmitPolicyConfig` below and `src/lib/apply/submit-policy.ts`.
   * Omitted => `"graduated"` everywhere, i.e. exactly the `autoFire` rules
   * above and nothing else (the behaviour before this field existed).
   * `autoFire.killSwitch` still stops every mode.
   */
  submitPolicy?: SubmitPolicyConfig;
  schedulingPolicy?: SchedulingPolicy;
  outreachApproval?: OutreachApprovalConfig;
  calendarWritePolicy?: {
    mode?: "propose" | "dry-run" | "auto";
    calendarId?: string;
    defaultDurationMinutes?: number;
    autoHandoffToCardea?: boolean;
  };
  /** Which assessments are worth taking (PANT-1966). Replies are sent only under `schedulingPolicy`. */
  assessmentPolicy?: AssessmentPolicy;
  /**
   * How the apply queue is drained: per-platform daily caps and the retry
   * limit. See `ApplyConfig` below and `src/lib/apply/queue.ts`. Omitted =>
   * the built-in defaults (`DEFAULT_PLATFORM_RATE_LIMITS`, 3 attempts).
   */
  apply?: ApplyConfig;
  /**
   * The public research gate (PANT-2754): research the employer/listing or
   * funding program from public pages before applying. See
   * `ResearchGateConfig` below. Omitted => both modes "required".
   */
  researchGate?: ResearchGateConfig;
  /**
   * Non-blocking scam alert and counterparty verification settings (PANT-2895).
   * Advisory by default (`mode: "warn"`): never blocks applying unless the user
   * explicitly opts in (`mode: "block-confirmed"` or per-domain/entity block).
   */
  scamScreen?: import("./config/scam-screen.js").ScamScreen;
  scamAlerts?: ScamAlertsConfig;
  hiringPosts?: import("./config/hiring-posts.js").HiringPosts;
  /** Two warm people a day (PANT-4817): docs/two-for-today.md. */
  twoForToday?: import("./config/two-for-today.js").TwoForToday;
  /**
   * Optional push path for error-severity issues (PANT-3099). `webhookUrl`
   * is only ever an `"env:VAR_NAME"` reference; `src/lib/notify/webhook.ts`
   * resolves it at send time and POSTs `{title, kind}` for every new error
   * issue, whatever `GIGRADAR_DISABLE_NOTIFICATIONS` says. Omitted => inert.
   * The other keys say what may interrupt the person (PANT-4782); their
   * defaults are in `src/lib/notify/policy.ts`.
   */
  notify?: { webhookUrl?: string } & import("./notify/policy.js").NotificationSettingsInput;
  /**
   * Which app-icon option (favicon + in-app header mark) to render — an id
   * from `APP_ICONS` in src/lib/app-icons.ts. Omitted (or an id that no
   * longer exists) falls back to `DEFAULT_APP_ICON_ID` there, never an
   * error — same "meaningful, valid do-nothing default" pattern as the
   * other optional fields on this interface. Not a secret, cosmetic only.
   */
  appIcon?: string;
  /**
   * ui-theme-system epic: which visual theme to render Dashboard/Config/
   * Issues in. Omitted defaults to "signal-deck" (gigradar-command-center
   * epic: promoted to default over the original "radar" theme, which
   * remains selectable) — same "meaningful, valid do-nothing default, no
   * migration needed for existing installs" pattern as appIcon above. Not
   * a secret, cosmetic only.
   */
  uiTheme?: "radar" | "editorial" | "terminal" | "signal-deck" | "signal-desk";
  /**
   * llm-provider-harness epic (supersedes llm-credential-modes' original
   * "oauth-token" kind -- live-tested and found non-functional). "api-key"
   * (today's only real behavior -- a raw key for `llmProvider` below, sent
   * via the AI SDK) or "claude-code-harness" (drives the local,
   * already-authenticated `claude` CLI directly, no secret value stored or
   * resolved for this kind at all). Omitted means "api-key",
   * byte-identical to every install before this field existed — see
   * env-store.ts's resolveLlmCredential() and llm-client.ts's
   * createAiSdkModel().
   */
  llmCredentialKind?: "api-key" | "claude-code-harness";
  /**
   * llm-provider-harness epic. Which provider's api-key mode uses --
   * meaningless when llmCredentialKind is "claude-code-harness". Omitted
   * means "anthropic", byte-identical to every install before this field
   * existed.
   */
  llmProvider?: "anthropic" | "openai" | "google";
  /**
   * chat-copilot-self-tuning epic. Opt-in, off by default (same
   * "omitted/false are identical, no tri-state" pattern as
   * autoDraftOnScan) -- when true, the chat co-pilot's propose_config_edit
   * tool skips its normal approve/reject pause and auto-executes
   * immediately, returning a distinct "auto_applied" chat event the UI
   * renders as a mandatory warning banner rather than silently applying
   * the change (owner's own words: "a toggle enabling it to auto fire
   * with a popup warning"). Applies ONLY to propose_config_edit -- every
   * other chat write tool (update_gig_status, generate_draft, etc.) is
   * completely unaffected by this toggle; see
   * agent-chat-loop.ts's runTurnLoop() for the exact scope boundary.
   */
  chatAutoApproveConfigEdits?: boolean;
  /**
   * Memory adapter (#255). Omitted => the built-in SQLite store only,
   * byte-identical to every install before this field existed. See
   * `MemoryConfig` below and `src/lib/memory/`.
   */
  memory?: MemoryConfig;
  /**
   * The owner's plugin switches (PANT-3931), keyed by a `plugins.manifest.json`
   * id such as `plugin.portunus`. Omitted, or a plugin missing here, means
   * on: nothing changes for an install before this field existed. `url` is
   * a plain service address that overrides the manifest's env var and
   * default; never a secret. See `src/lib/plugins/manager.ts`.
   */
  plugins?: Record<string, { enabled?: boolean; url?: string }>;
  /**
   * Practice lessons (PANT-4336): "Practise this" on a handed-over gap or a
   * round's preparation asks Kuebiko for a carried session on that topic and
   * Cardea to hold it. Kuebiko's and Cardea's addresses come from
   * `plugins` (plugin.kuebiko, plugin.cardea). `cardeaReceptionist` is the
   * slug of the receptionist whose model is Kuebiko's carrier;
   * `cardeaToken` is an "env:VAR" reference to a Cardea operator token with
   * write scope, never the token. Omitted => no lesson is offered and
   * nothing else changes. See `src/lib/practice/lesson.ts`.
   */
  practice?: { cardeaReceptionist: string; cardeaToken: string };
  /**
   * Events from Cardea (PANT-4785): messages, bookings and calls it reports
   * on `POST /api/cardea/events`, and what it asks before it answers on
   * `/api/cardea/context`. `inboundToken` is an "env:VAR" reference to the
   * token Cardea sends, never the token. `mustNotSay` adds the owner's own
   * lines to what Cardea is told not to say. Omitted => both addresses
   * refuse every request. See `docs/cardea-events.md`.
   */
  cardea?: { inboundToken: string; mustNotSay?: string[] };
  /**
   * Urgent texts (PANT-4904): the few events that deserve a text at once
   * (an offer, a call in the next 48 hours booked/moved/cancelled, an answer
   * or signature due by tomorrow, paid work ready or lapsing, an account
   * problem confirmed on the site, a run blocked on the owner). GigRadar
   * decides and logs every decision; Cardea sends the text. `kinds` narrows
   * the list (omitted => all), `hours` is the local window a text may go out
   * in (omitted => any time), `timeZone` defaults to `profile.timezone`.
   * `send.url` is where Cardea takes alerts; `send.token` an "env:VAR"
   * reference, never the token. Omitted or `enabled: false` => nothing is
   * sent, and decisions are still logged. See `docs/urgent-events.md`.
   */
  urgentAlerts?: {
    enabled: boolean;
    kinds?: ("offer" | "booking-soon" | "due-soon" | "work-ready" | "account-problem" | "blocked-run")[];
    hours?: { from: string; to: string };
    timeZone?: string;
    send?: { url: string; token?: string };
    blockedRunMinutes?: number;
  };
  /**
   * Accounts registry (PANT-1941, #349): every board, network and public
   * profile the applicant keeps an account on. Omitted => no accounts, and
   * nothing else changes. See `AccountConfig` below and `src/lib/accounts/`.
   */
  accounts?: AccountConfig[];
  /**
   * Episodic intake (PANT-2180, #400): the scheduled Circleback sync and git
   * commit summaries that feed the consolidation review queue (debrief mail
   * arrives through the mail sweep). Omitted => no intake job runs. See `EpisodesConfig` below and
   * `src/lib/episodes/`.
   */
  episodes?: EpisodesConfig;
  /**
   * Career Growth / Skill-Bridge (PANT-2180): role archetypes the owner
   * measures their graph against. See `src/lib/career-growth/`.
   */
  careerGrowth?: CareerGrowthConfig;
}

/** Episodic intake settings. Every field is optional; absent means off. */
export interface EpisodesConfig {
  /** How the owner appears in meetings and mail, so they are never proposed as a contact. */
  owner?: { names?: string[]; emails?: string[] };
  /** Circleback meeting notes. `apiKey` is always an "env:VAR_NAME" reference. */
  circleback?: { apiKey: string; enabled?: boolean };
  /** Weekly commit summaries from local repos, filtered by author. */
  git?: { repos: Array<{ path: string; name?: string }>; authors: string[]; days?: number };
}

/** Career Growth settings. */
export interface CareerGrowthConfig {
  archetypes?: Array<{ name: string; description?: string; requirements: Array<{ name: string; weight?: number }> }>;
}

/** How an account signs in. A label only; gigradar never signs in with it. */
export type AccountSignInMethod = (typeof ACCOUNT_SIGN_IN_METHODS)[number];

/**
 * One account on one platform (accounts registry, PANT-1941). The
 * registry is the owner's record of where they are listed; health is
 * derived from what gigradar already stores (session, tracker sync, source
 * scan, profile snapshot), never kept here.
 */
export interface AccountConfig {
  /** Stable id, lowercase letters, digits and dashes. */
  id: string;
  /** Platform id: a built-in descriptor (src/lib/accounts/platforms.ts), a registered one, or a source id. */
  platform: string;
  label?: string;
  /** Public handle, filled into the platform's `publicProfilePattern`. */
  handle?: string;
  /** Public profile address. */
  profileUrl?: string;
  /** Where the owner edits the profile. */
  editUrl?: string;
  /** Programs joined, free text with dates (e.g. joined "2026-03"). */
  programs?: { name: string; joined?: string; notes?: string }[];
  /** Linked source ids. Omitted => the configured sources the platform descriptor lists. */
  sourceIds?: string[];
  /** Linked tracker ids. Omitted => the registered trackers the platform descriptor lists. */
  trackerIds?: string[];
  /**
   * Sign-in method, as a reference only. `credentialRef` is an
   * "env:VAR_NAME" or a secrets-broker "pantheon:<tag selector>" reference
   * and is never resolved by the registry.
   */
  signIn?: { method: AccountSignInMethod; note?: string; credentialRef?: string };
  /**
   * For an ATS whose candidate accounts are per employer (Workday): the
   * tenant hosts this account is on ("acme.wd5.myworkdayjobs.com"). The
   * owner keeps one Workday entry and lists every tenant here.
   */
  tenants?: string[];
  notes?: string;
}

/**
 * Selects a second memory backend beside the built-in SQLite store
 * (`src/lib/memory/`). The local store is always written; the backend named
 * here receives a copy of each record and is asked first on recall. If it
 * fails, gigradar raises an issue and carries on with the local store.
 */
export interface MemoryConfig {
  /** A registered backend's id. "local" means the built-in store only. */
  backend: string;
  /** Path to the module that registers the backend (absolute, or relative to the directory holding config.json). Not needed when the backend is already registered. */
  plugin?: string;
  /** Passed to the backend. Top-level "env:VAR_NAME" strings are resolved first; keep secrets as references, never raw values. */
  settings?: Record<string, unknown>;
  /** How long one backend call may take before it counts as failed. Default 5000. */
  timeoutMs?: number;
}

/**
 * One `(sourceId, tier)` pair's auto-fire trust configuration
 * (graduated-auto-fire-trust epic). `minApprovals` is the graduation
 * threshold -- see `approvedCount()`/`isGraduated()` in
 * `src/lib/apply/autofire.ts`. `dailyCap` stops this rule from auto-firing when
 * recorded applications across all channels reach its rolling 24-hour limit.
 *
 * `groupId` (group-aware-auto-fire-trust story, group-scoped-automation-
 * fixes epic) is OPTIONAL. `undefined` -- the default, and every rule
 * configured before this field existed -- means "applies regardless of
 * which of the owner's groups matched," byte-identical to this rule's
 * behavior before `groupId` existed. An explicit `groupId` scopes the
 * rule to gigs that are green-tier for THAT SPECIFIC group (via
 * `Gig.matchedGroupTiers?.[groupId]`, never the flat `Gig.tier`) --
 * mirrors `SourceConfig.groupIds`'s own established "unscoped = every
 * group, explicit = just these" convention (see that field's own doc
 * comment) rather than inventing a second convention for the same shape
 * of problem. See `src/lib/apply/autofire.ts`'s `findAutoFireRule()`/
 * `evaluateAutoFire()` for the full matching/precedence contract, and
 * `.pHive/epics/group-scoped-automation-fixes/docs/design-discussion.md`
 * §2 for the full rationale (this is the safer default for a trust
 * system: an ungraduated group's gigs never silently inherit another
 * group's already-earned trust).
 */
export interface AutoFireRuleConfig {
  sourceId: string;
  tier: Tier;
  /** See this interface's own doc comment above. Omitted means "any group." */
  groupId?: string;
  enabled: boolean;
  minApprovals: number;
  dailyCap: number;
}

/**
 * Who decides when an application is sent.
 *
 * - `manual`: gigradar never submits. The owner applies by hand and records it.
 * - `on-approval`: a draft is submitted as soon as the owner approves it.
 * - `graduated`: the `autoFire` rules decide (per source/tier, after
 *   `minApprovals` approvals). This is what an omitted policy means in an
 *   existing config; a new install's first save writes `manual`.
 * - `auto`: every drafted gig that passes the checks is submitted with no
 *   per-draft approval.
 */
export type SubmitMode = "manual" | "on-approval" | "graduated" | "auto";

/** Who changed the kill switch: the owner (dashboard) or an agent (MCP). Only the owner may clear it. */
export type KillSwitchActor = "owner" | "agent";

/** Overrides the default mode for the gigs it matches. Every field given must match; first matching override wins. */
export interface SubmitPolicyOverride {
  sourceId?: string;
  /** Matches when the gig has this tier (for `groupId` if given, else for any group). */
  tier?: Tier;
  /** Matches when the gig matched this group. */
  groupId?: string;
  mode: SubmitMode;
  /** Daily cap for gigs this override matches, in `on-approval`/`auto`. Omitted => the policy's `dailyCap`. Counted the same way (every source and channel). */
  dailyCap?: number;
}

/**
 * The owner-configurable submit policy (`Config.submitPolicy`). The mode is
 * a setting, not a rule of the core: every value from `manual` to `auto`
 * is supported, per source/tier/group through `overrides`.
 */
export interface SubmitPolicyConfig {
  /** The mode for every gig no override matches. */
  default: SubmitMode;
  overrides?: SubmitPolicyOverride[];
  /** Cap on applications recorded in a rolling 24h, counted across every source and channel, for `on-approval` and `auto` (`graduated` uses each rule's own `dailyCap`, counted the same way). An override's own `dailyCap` wins for the gigs it matches. Omitted => `DEFAULT_SUBMIT_DAILY_CAP` (3). */
  dailyCap?: number;
  /** `auto` only: tiers that may be submitted. Omitted => `["green"]`. */
  autoTiers?: Tier[];
  /** `auto` only: require the rate to be in-band for the same group. Omitted => true. */
  requireInBand?: boolean;
  /** Evaluate and log every decision, but send nothing. For testing a policy before turning it on. */
  dryRun?: boolean;
  /**
   * Priority levels (`apply.priorityLevels` ids) whose gigs pass the fit check
   * of a mode, whatever their tier and band (PANT-3141). Only `graduated` and
   * `auto` check fit. With no levels configured this does nothing.
   */
  eligibleLevels?: { graduated?: string[]; auto?: string[] };
  /**
   * What a decision does when information about the gig is missing rather
   * than wrong (#657): `block` refuses, `allow` lets the decision pass with a
   * note in its reasons. Omitted keys keep the behavior from before the
   * setting: `tier` and `draft` block, `fitScore` and `pay` allow. A missing
   * draft is allowed only for channel `agent` (an agent that fills the form
   * itself, or the apply loop, which fills it from answer memory); a send
   * through a SubmitAdapter always needs its draft.
   */
  missingInfo?: Partial<Record<MissingInfoKind, MissingInfoSetting>>;
}

/** Information a submit decision can lack (#657): no tier, no fit score, no draft, no posted pay. */
export type MissingInfoKind = "tier" | "fitScore" | "draft" | "pay";

export type MissingInfoSetting = "block" | "allow";

/** One piece of missing information a decision found, and what the owner's setting made of it. */
export interface MissingInfo {
  kind: MissingInfoKind;
  setting: MissingInfoSetting;
  /** The config key that controls it; null when no setting can change it (a SubmitAdapter send with no draft). */
  configKey: string | null;
  reason: string;
}

/** A cap on applications to one platform. */
export interface PlatformRateLimit {
  /** Hard daily limit on the platform. 0 switches the platform off. */
  perDay: number;
  /** Safety buffer kept in reserve out of `perDay` (e.g. perDay 35, reserveBuffer 3 => 32 effective/day). Omitted => 0. */
  reserveBuffer?: number;
  /** How the platform's daily allowance resets. Default "rolling-24h" ("utc-day" for LinkedIn Easy Apply). */
  resetWindow?: "rolling-24h" | "utc-day";
}

/** Multi-run daily pacing settings (`Config.apply.pacing`). Every field is optional with 4x/day paced defaults. */
export interface ApplyPacingConfig {
  dailyTarget?: number;
  levelCeilings?: Record<string, number>;
  /** How many daily slices to spread each platform's effective daily budget across (1-12). Default 4. */
  runsPerDay?: number;
  /** Spread each platform's daily budget across runs instead of draining the whole day in one batch. Default true. */
  spreadAcrossRuns?: boolean;
  /** Carry unused budget from earlier slots in the same day forward into later slots (never exceeding effective daily cap). Default true. */
  carryoverUnused?: boolean;
  /** Run paced apply immediately after each scheduled crawl/scan + rescore cycle. Default true when pacing is enabled. */
  runAfterScan?: boolean;
  /** Local wall-clock times (HH:mm in profile.timezone) defining the daily slots, e.g. ["08:00", "11:00", "14:00", "17:00"]. */
  slotTimes?: string[];
}

/** Continuous rescoring, freshness boost, and low-fit/stale eviction settings (`Config.apply.ranking`). */
export interface ApplyRankingConfig {
  /** Re-evaluate queued items' tier, rate band, fit score, and staleness before applying. Default true. */
  rescoreBeforeApply?: boolean;
  /** Newly-seen or posted roles within this many hours receive a freshness boost. Default 12. */
  freshnessBoostHours?: number;
  /** Relative weight for match fit score / tier in composite queue priority. Default 0.45. */
  fitWeight?: number;
  /** Relative weight for posted pay in composite queue priority. Default 0.30. */
  payWeight?: number;
  /** Relative weight for freshness in composite queue priority. Default 0.25. */
  freshnessWeight?: number;
  /** Annual posted pay that earns the full pay component; pay above it scores the same. Default 400000. */
  payAnchorAnnual?: number;
  /** Queue items older than this many days lose priority each day so fresher roles leapfrog them. Default 3. */
  staleDecayAfterDays?: number;
  /** Stale non-draft, non-top-fit queue items older than this many days are evicted from repeat apply. Default 7. */
  evictAfterDays?: number;
  /** Minimum fit score (0-1) for scored non-draft gigs before they are evicted from the apply queue. Default 0.35. */
  minFitScore?: number;
  /** Evict queued non-draft gigs whose tier is red or whose match band is out-of-band. Default true. */
  evictRedAndOutOfBand?: boolean;
}

/**
 * Apply-queue settings (`Config.apply`). Separate from `submitPolicy`:
 * that decides whether an application is sent at all, this paces and ranks
 * the ones that are.
 */
export interface CompanyApplyCap {
  maxApplications: number;
  windowDays: number;
  cooldownDays?: number;
  note?: string;
  sourceUrl?: string;
}

/**
 * How sibling roles at one employer share its remaining budget (#434).
 * Every field is optional; the defaults live in src/lib/apply/company-slots.ts.
 */
export interface CompanySlotBudgetConfig {
  /** Off => every role is claimable as before. Default true. */
  enabled?: boolean;
  /** Hours a newly seen role at a capped employer waits so siblings from the same scan cycle can compete. Default 12. */
  holdbackHours?: number;
  /** Slots kept free for a better-fitting arrival while roles are still in their holdback window. Default 1. */
  reserveBestFitSlots?: number;
  /** A role at or above this fit (0-1) may use a reserved slot straight away. Default 0.85. */
  immediateReleaseFitScore?: number;
  /** Concurrent open applications per employer, independent of the rolling cap. */
  defaultMaxOpenPerCompany?: number;
  /** Lock the next best waitlisted sibling when a locked role closes or is ignored. Default true. */
  autoPromoteWaitlisted?: boolean;
}

export type ResearchGateMode = "off" | "advisory" | "required";

/** Mirrors `ResearchGateConfigSchema` in src/lib/config/schema.ts. */
export interface ResearchGateConfig {
  /** Gig applications: "required" blocks a send without a fresh dossier, "advisory" only warns. Default "required". */
  applicationsMode?: ResearchGateMode;
  /** Funding drafting/partner outreach/submission. Default "required". */
  fundingOutreachMode?: ResearchGateMode;
  /** How long a company/funding dossier stays fresh, 1-720. Default 168. Gig dossiers last at most 24h. */
  cacheTtlHours?: number;
  /** Same-origin links followed from the seed pages, 0-10. Default 4. */
  maxFollowLinks?: number;
}

export type ScamAlertsMode = "warn" | "block-confirmed";

/** Mirrors `ScamAlertsConfigSchema` in src/lib/config/schema.ts. */
export interface ScamAlertsConfig {
  /** Enable counterparty verification & scam alert warnings. Default true. */
  enabled?: boolean;
  /** "warn" (default, never blocks) or "block-confirmed" (blocks only explicitly blocked entities/domains). */
  mode?: ScamAlertsMode;
  /** Query public RDAP for domain age and registrant metadata. Default true. */
  rdapEnabled?: boolean;
  /** RDAP HTTP timeout in ms. Default 4000. */
  rdapTimeoutMs?: number;
  /** Domains younger than this many days emit a caution signal. Default 180. */
  youngDomainDays?: number;
  /** Domains younger than this many days emit a high_risk signal. Default 90. */
  highRiskDomainDays?: number;
}

export type CounterpartyVerdict = "verified" | "caution" | "high_risk" | "unknown";
export type CounterpartySignalSeverity = "info" | "caution" | "high_risk";
export type CounterpartyDisposition = "dismissed" | "blocked";

export interface CounterpartySignal {
  code: string;
  severity: CounterpartySignalSeverity;
  label: string;
  detail: string;
}

export interface CounterpartyVerification {
  key: string;
  domain: string | null;
  entityName: string | null;
  verdict: CounterpartyVerdict;
  riskScore: number;
  signals: CounterpartySignal[];
  rdapCreatedAt: string | null;
  rdapCountry: string | null;
  checkedAt: string;
  userDisposition: CounterpartyDisposition | null;
  dispositionNote: string | null;
  updatedAt: string;
}

export interface ScamAlertSummary {
  key: string;
  domain: string | null;
  entityName: string | null;
  verdict: CounterpartyVerdict;
  riskScore: number;
  signals: CounterpartySignal[];
  rdapCreatedAt: string | null;
  rdapCountry: string | null;
  userDisposition: CounterpartyDisposition | null;
  dispositionNote: string | null;
  checkedAt: string;
}

export interface PriorityLevel {
  id: string;
  label: string;
  engagement?: { types: EngagementType[]; unknownType: "exclude" | "include" };
  rate?: { atLeast: number; unit: "hour" | "year"; compareAt?: "min" | "upper-mid" | "max" };
  unbanded?: "include" | "exclude";
  titleKeywords?: string[];
  descriptionKeywords?: string[];
  groupIds?: string[];
  /** Kebab-case name shared by levels that are to take turns. Accepted, but nothing reads it yet. */
  turnGroup?: string;
}

/** What enters the apply queue by itself after a scan. See src/lib/apply/queue-fill.ts. */
export interface QueueFillConfig {
  /** Fill after each scan. The `fill_apply_queue` tool works either way. */
  enabled: boolean;
  /** Priority level ids to take gigs from. Defaults to all levels. */
  levels?: string[];
  /** Most rows one fill adds. Defaults to twice `pacing.dailyTarget`, or 20 without one. */
  perRun?: number;
  /** Also take good gigs whose pay is not posted. Defaults to true. */
  includePayNotPosted?: boolean;
}

/** Posted pay above a limit is marked "check pay". Never a reason to hold or skip a gig. */
export interface PayCheckConfig {
  /** Default 2500. */
  hourlyAbove?: number;
  /** Default 150000. */
  monthlyAbove?: number;
  /** Default 5000000. */
  annualAbove?: number;
}

export interface ApplyConfig {
  payCheck?: PayCheckConfig;
  /** First matching level wins. */
  priorityLevels?: PriorityLevel[];
  /** Defaults to drain-last. */
  unleveled?: "drain-last" | "hold";
  /**
   * The level id that good gigs with unknown pay go just before. Defaults to
   * the last level; with one level they go after it.
   */
  payNotPostedBefore?: string;
  /** Omitted: nothing is queued by itself. */
  queueFill?: QueueFillConfig;
  /** Minutes without an outcome before an application needs attention. Defaults to 20. */
  stuckAfterMinutes?: number;
  stuckLeaseMinutes?: number;
  stuckAutoAbandonDays?: number;
  stuckAbandonReasons?: string[];
  defaultCompanyCap?: CompanyApplyCap;
  stuckSlotHoldHours?: number;
  companyCaps?: Record<string, CompanyApplyCap>;
  useBuiltInCompanyCaps?: boolean;
  /** Best-fit role locking at capped employers (#434). */
  companySlots?: CompanySlotBudgetConfig;
  /** Local daily drain time (HH:mm in profile.timezone). Omit to disable. */
  dailyDrainTime?: string;
  /**
   * Daily caps keyed by platform id (see `platformForUrl()`), e.g.
   * `{ "linkedin-easy-apply": { "perDay": 35, "reserveBuffer": 3, "resetWindow": "utc-day" } }`.
   * An entry here replaces the built-in default for that platform; a platform
   * with neither is uncapped.
   */
  rateLimits?: Record<string, PlatformRateLimit>;
  /** How many times a queue item is tried before a `failed` result parks it. Omitted => 3. */
  maxAttempts?: number;
  /**
   * Whether each application goes out with a resume tailored to its listing
   * (#463). Omitted => `applyProfile.tailoring.enabled`, else false. Either
   * way the stored resume choice is sent when a tailored one is not ready.
   */
  tailorResumePerApplication?: boolean;
  /** Multi-run pacing across the day (4x/day defaults). */
  pacing?: ApplyPacingConfig;
  /** Pre-apply rescoring, freshness boost, staleness decay, and low-fit eviction. */
  ranking?: ApplyRankingConfig;
  /**
   * How a job with no posted pay ranks in the apply queue (#657, #749).
   * `neutral` (default): it is ranked on the rest of its fit, and under a
   * private floor it stands with the jobs that clear it. `lowest`: the ranking
   * before #657, where unknown pay counts as zero pay and ranks below the
   * jobs that clear a floor.
   */
  unknownPay?: "neutral" | "lowest";
}

/**
 * One row of `evaluateAutoFire()`'s append-only decision log
 * (`autofire_decisions` table, graduated-auto-fire-trust epic) -- written
 * for EVERY evaluation, fired or not, so a config-drift question ("why did
 * this fire / why didn't it") is always answerable from real history, not
 * current config state (which may have changed since).
 */
export interface AutoFireDecision {
  gigKey: string;
  decidedAt: string;
  fired: boolean;
  reasons: string[];
  /** The AutoFireRuleConfig in effect at decision time, or undefined when no per-pair rule was ever loaded (e.g. the kill switch stopped evaluation first). */
  ruleSnapshot?: AutoFireRuleConfig;
  /** The submit mode this decision was made under (not persisted as its own column; named in `reasons`). Undefined when evaluation stopped before the mode was resolved. */
  mode?: SubmitMode;
  /** True when every check passed but `submitPolicy.dryRun` held the submission back. */
  dryRun?: boolean;
  /** One entry per refusal, in `reasons` order: the rule that refused and the config key that controls it (not persisted). */
  refusals?: SubmitRefusal[];
  /** The missing information the decision found, blocked or allowed (#657; not persisted: an allowed one is named in `reasons`). */
  missingInfo?: MissingInfo[];
}

/** The rules a submit decision can refuse on (PANT-3141). */
export type SubmitRule =
  | "gig" | "parked" | "started-no-outcome" | "kill-switch" | "mode" | "approval" | "graduated-rule" | "graduation"
  | "employer-cap" | "employer-slot" | "research" | "submit-adapter" | "fit-tier" | "fit-band"
  | "draft" | "fresh" | "paywall" | "daily-cap" | "dry-run" | "already-applied" | "scam-alert" | "missing-info" | "pay-floor";

/** One refusal: the reason as worded in `reasons`, the rule behind it, and the config key that controls it (null for a fixed check no setting changes). */
export interface SubmitRefusal {
  rule: SubmitRule;
  configKey: string | null;
  reason: string;
  /** Set when the refusal is for missing information, not a blocking reason (#657). */
  missing?: MissingInfoKind;
}

export type Rate = { min?: number; max?: number; unit: "hour" | "month" | "year" };

export interface CompAnomaly {
  status: "unit-corrected" | "confirmed-extreme" | "flagged-unverified" | "owner-confirmed";
  /** "hourly-over-1000" is only read: flags stored before `apply.payCheck` carry it. */
  triggers: ("hourly-over-1000" | "hourly-over-limit" | "annual-under-20000" | "annual-over-limit" | "monthly-out-of-range" | "text-unit-mismatch")[];
  /** What the board posted; stays beside a corrected rate. */
  originalRate: Rate;
  correctedRate?: Rate;
  confidence?: "high" | "medium" | "low";
  evidenceQuote?: string;
  reason: string;
  checkedAt: string;
  source: "heuristic" | "llm" | "manual";
  /** Set when the pay was read on the employer's own posting, which beats a board's copy. */
  readFrom?: "employer";
}

/** A normalized gig, whatever source it came from. */
/** One way to apply for a local opening (Gig.howToApply), each carrying its evidence. */
export type HowToApplyAction =
  | {
      kind: "apply-online";
      /** The listing's own page, or the employer's apply link it names. */
      url: string;
    }
  | {
      kind: "contact";
      channel: "email" | "phone";
      /** The address or number exactly as the employer published it. */
      value: string;
      /** Who it reaches, as a role the employer named ("Hiring", "Front desk"); never a person's name. */
      role?: string;
      /** The page the contact was published on. */
      publishedOn: string;
    }
  | {
      kind: "walk-in";
      /** The workplace address the listing or employer states. */
      address: string;
      /** A map search for that address, built from the address alone. */
      mapUrl: string;
      /** The role to ask for at the counter ("the store manager"); never a person's name. */
      askFor: string;
      /** Why walking in is reasonable here: the listing says so, or the kind of workplace takes walk-ins. */
      why: string;
      /** A quieter time to stop by. Always an estimate, with what it rests on. */
      offPeak?: { window: string; estimate: true; basis: string };
    };

export interface Gig {
  /** Current resume selection when returned by a resume-aware scan or read surface. */
  resumeChoice?: ResumeChoice;
  sourceId: string;
  externalId: string;         // stable id within the source (for dedup)
  title: string;
  company?: string;
  url: string;                // the REAL listing url, never a search page
  rate?: Rate;
  compAnomaly?: CompAnomaly;
  weeklyHours?: number;
  remote?: boolean;
  /**
   * Where the board says the work is, as the board wrote it ("Remote (USA
   * only)", "UK (London)", "Berlin, Germany"), when it shows one. Unset means
   * the board did not say; never a guess. The gate reads it for
   * `Needs.locations` (matching/gate.ts).
   */
  location?: string;
  /**
   * Coordinates of the workplace, when the source states them (a listing's
   * own lat/lng, or a geocode the source itself supplies). Unset means the
   * source gave none; never a guess. The gate's `distance` rule reads it for
   * `Needs.radiusMiles`.
   */
  geo?: { lat: number; lng: number };
  /**
   * How to apply for a local, in-person opening (PANT-3982), when the source
   * found evidence for each way. Built only by
   * `local-openings/how-to-apply.ts` `buildHowToApply()`, which drops any
   * action whose evidence is missing: apply online needs the listing's own
   * URL, contact needs a contact the employer published (with the page it
   * was published on), walk in needs a stated address and a reason to walk
   * in. Unset for every other source.
   */
  howToApply?: HowToApplyAction[];
  contractToHire?: boolean;
  /**
   * A source's EXPLICIT engagement-type signal, when it has one (e.g.
   * BuiltIn's JobPosting JSON-LD `employmentType: "FULL_TIME"` —
   * live-confirmed present on real listings). Deliberately 3-way, not
   * 4-way: "contract-to-hire" is never set here — that signal already has
   * its own dedicated `contractToHire` field above, which
   * matching/gate.ts's effectiveEngagementType() takes priority over this
   * field. Unset (most sources/listings) means "no explicit source
   * signal" — the gate falls back to inferring from `rate.unit` instead of
   * treating this as "unknown, always passes."
   */
  employmentType?: "contract" | "fractional" | "full-time";
  stage?: "fresh" | "stale" | "proposed" | "unknown";
  postedAt?: string;          // ISO date
  /**
   * When the listing stops taking applications (ISO date or datetime), when
   * the source states one: a JobPosting's `validThrough`, an RFP or grant
   * deadline. Unset means the source did not say, never a guess. The daily
   * brief ranks a listing that closes soon ahead of an equal one that does
   * not (src/lib/daily/brief.ts).
   */
  closesAt?: string;
  /**
   * The listing's off-site apply URL, when the source shows one (a LinkedIn
   * posting whose Apply button leaves LinkedIn, e.g. a Ladders repost). The
   * store matches it against other boards' listing ids, so the repost and
   * the direct listing stay one gig (store/gigs.ts linkDuplicateGig).
   */
  applyUrl?: string;
  /**
   * The board's own match score for this listing (0-100), for boards that
   * rank every job against a resume and preferences stored on the board
   * (TalentHop, Jobgether; PANT-1961). Shown beside gigradar's own
   * `matchScore`; it never feeds the gate, tiering or ranking.
   */
  boardMatchScore?: number;
  /**
   * The source id of the board that gave `boardMatchScore`. It differs from
   * `sourceId` when the board's listing merged into the same job stored
   * from another source. Set by the store; a source need not fill it.
   */
  boardMatchSource?: string;
  /**
   * True when the source itself shows this posting as closed ("No longer
   * accepting applications", a board's closed state). A closed gig is never
   * matched or inserted; recordScan marks a stored one unavailable, even for
   * an incremental source whose absences prove nothing.
   */
  closed?: boolean;
  /**
   * Set when this scan asked for the posting's own page and it did not say
   * closed (that is `closed: true`): "open" when the page was recognized and
   * takes applications, "unclear" when it failed to load or was not
   * recognized. Unset when no page was read. Only "open" reopens a stored gig
   * whose page had said closed; a place in a list does not (#700).
   */
  pageRead?: "open" | "unclear";
  /**
   * True when the board that listed this gig required payment to see it or
   * to apply (a subscription, a trial, a "premium" upsell; PANT-1965).
   * gigradar never pays: the gig is kept so the owner sees it and so the
   * cross-board dedupe knows it, but evaluateAutoFire() refuses it unless
   * an employer ATS link (`applyUrl`) is known to apply at instead.
   */
  paywalled?: boolean;
  /**
   * True when the board's own listing page (`url`) sits behind a bot or
   * verification check (Himalayas; PANT-3142). Nothing reads that page
   * headless: research reads the employer's `applyUrl` instead when one is
   * known, and otherwise the page is left to the visible-browser path (the
   * owner's own browser, the co-pilot).
   */
  visibleBrowserOnly?: boolean;
  description?: string;
  raw?: unknown;              // original payload for debugging
  /**
   * GREEN/YELLOW/RED role-area classification (matching/tiering.ts). NOT set
   * by a Source — a source only reports what the listing itself says. The
   * runner computes this via tier() after gate() and stamps it on here so it
   * rides through the store's normal upsert path (see store/gigs.ts) instead
   * of recordScan()/SourceScanBatch needing a parallel shape just to carry
   * one extra value alongside each Gig.
   */
  tier?: Tier;
  /**
   * `EngagementProfile.id`s this gig cleared, stamped on by the runner from
   * `MatchResult.matchedProfiles` — same "optional because a raw
   * Source-returned Gig hasn't been through gate() yet, stamped by the
   * runner afterward, rides through the store's normal upsert path"
   * pattern as `tier` above. An adapter's `fetch()` never sets this.
   */
  matchedProfileIds?: string[];
  /**
   * new-domain-group-live-verification story (dynamic-groups-band-audit
   * epic). Every evaluated group's OWN `matchedProfileIds`
   * (`Record<groupId, string[]>`), independent of pass/fail — mirrors
   * `matchedGroupTiers`/`matchedGroupBands`'s own per-group shape exactly.
   * Real, live-verified gap this story found: the flat `matchedProfileIds`
   * above is anchored to the PRIMARY (first-in-scope) group only
   * (runner.ts), so a NON-primary group's own giglist page (`/[group]/
   * gigs`) was rendering the primary group's engagement-profile id as a
   * raw, meaningless string badge for gigs that never cleared any profile
   * of the group actually being viewed. This field lets that page resolve
   * its OWN group's real matched profiles instead (see dashboard-filter.ts's
   * `resolveDisplayProfileIds()`).
   */
  matchedGroupProfileIds?: Record<string, string[]>;
  /**
   * multi-group-architecture epic — every `GroupConfig.id` this gig
   * cleared (its gate passed), stamped on by the runner from
   * `matchGroups()`. Same "optional, stamped after gate(), rides through
   * the store's normal upsert path" pattern as `matchedProfileIds` above
   * — a group never OWNS a gig, several can match at once.
   */
  matchedGroupIds?: string[];
  /**
   * Every group's OWN tier result (`Record<groupId, Tier>`), independent
   * of whether that group's gate passed — mirrors how `tier` above is
   * already independent of gate pass/fail. Lets a future per-group
   * dashboard show "green for your fractional-CTO search, yellow for
   * your SWE search" for the same real gig.
   */
  matchedGroupTiers?: Record<string, Tier>;
  /**
   * ai-match-verification epic — one entry per `GroupConfig.id` whose
   * `aiVerify: true` actually ran an LLM check on this gig (see
   * `GroupConfig.aiVerify`'s own doc comment), `confirmed`/`reason` from
   * `matching/ai-verify.ts`'s `verifyGroupMatch()`. A group this gig
   * never heuristically matched, or whose `aiVerify` is off/unset, or
   * that ran with no LLM credential resolved, has NO entry here — this is
   * an audit trail of checks that actually happened, never a full
   * per-group map.
   */
  aiFlags?: Record<string, { confirmed: boolean; reason: string }>;
  /**
   * customizable-tier-scoring epic. The FIRST in-scope ("primary") group's
   * own `MatchResult.score` (matching/gate.ts's `scoreOf()` — a 0-1
   * rate/fit/hours/freshness composite), persisted for the first time
   * (previously computed fresh every scan and thrown away — see
   * matching/gate.ts's `gate()`). Same backward-compat anchoring
   * convention as the flat `tier`/`matchedProfileIds` fields above.
   */
  matchScore?: number;
  /** Every in-scope group's OWN score (`Record<groupId, number>`), independent of pass/fail — mirrors `matchedGroupTiers`'s own "recorded regardless of gate outcome" convention. Feeds `TierScoringMode`'s "score-threshold"/"percentile" computation. */
  matchedGroupScores?: Record<string, number>;
  /**
   * rate-band-match-quality epic. The PRIMARY group's own `MatchBand`
   * (matching/match-band.ts's `computeMatchBand()`) — same backward-compat
   * anchoring convention as flat `tier`/`matchScore` above. Orthogonal to
   * `tier`: `tier` answers "right kind of role" (keyword-only), this
   * answers "is the rate actually in range." Both independent of gate()
   * pass/fail, same as `tier` already is.
   */
  matchBand?: MatchBand;
  /** Every in-scope group's OWN `MatchBand` (`Record<groupId, MatchBand>`), independent of pass/fail — mirrors `matchedGroupTiers`'s own per-group shape exactly. */
  matchedGroupBands?: Record<string, MatchBand>;
  /**
   * rank-buckets epic. The PRIMARY group's own `RankBucketAssignment` —
   * same backward-compat anchoring convention as flat `tier`/`matchBand`
   * above. `undefined` means either the primary group has no
   * `rankBuckets` configured, or this gig predates the epic — callers
   * treat both identically (no bucket UI/filter state), never a guess.
   */
  rankBucket?: RankBucketAssignment;
  /** Computed after group verification, consumed by the store on upsert. */
  priorityAssignment?: import("./matching/priority-level.js").PriorityAssignment;
  /** Every in-scope group's OWN `RankBucketAssignment` (`Record<groupId, RankBucketAssignment>`) — mirrors `matchedGroupBands`'s own per-group shape exactly. */
  matchedRankBuckets?: Record<string, RankBucketAssignment>;
  /**
   * a-imports-assessed (PANT-3103): what `assessGig()` had to judge.
   * "title-only" when the gig had no description, so its tier, band and
   * score come from the title alone; explain_gate shows that as a reason.
   * Unset on a gig nothing assessed.
   */
  assessment?: GigAssessmentKind;
}

/** What a gig's assessment was based on: its description, or its title alone. */
export type GigAssessmentKind = "full" | "title-only";

/** The reason explain_gate gives for a title-only assessment. */
export const TITLE_ONLY_ASSESSMENT_REASON =
  "Title only: the listing had no description, so its tier, band and score were judged from the title alone.";

/** How GigRadar reaches Sosia: `command` is run as `<command...> prove -- <skill>` and prints JSON. */
export interface SosiaConfig {
  enabled: boolean;
  /** For example `["node", "/path/to/sosia/src/cli.ts"]`. Sosia finds its own twin from its own environment. Required when enabled. */
  command?: string[];
  /** Per question; default 5000. */
  timeoutMs?: number;
  /**
   * Names of further environment variables the command gets. By default it
   * gets only PATH, HOME, locale and temp settings and `SOSIA_*`, never the
   * rest of GigRadar's environment.
   */
  env?: string[];
}

/**
 * One LLM-drafted application: a cover message plus any structured answers
 * to application-specific questions the gig listing implies (keyed by
 * question text; empty object if none apply). Produced by
 * `apply/draft.ts`'s `generateDraft()`, grounded strictly in real
 * `Profile`/`ApplyProfileConfig`/`Gig` data — never fabricated. Persisted
 * JSON-stringified in `application_drafts.content` (`src/lib/store/`).
 */
export interface DraftContent {
  warnings?: string[];
  sanitizedChanges?: import("./outbound/sanitize.js").Replacement[];
  /** Original generated wording, captured on the first applicant edit. */
  originalWording?: Pick<DraftContent, "coverText" | "answers">;
  grounding?: DraftGrounding;
  coverText: string;
  answers: Record<string, string>;
  /**
   * platform-aware-application-drafting epic. Which real application UX
   * this draft was written for — deep-dive-audit-and-testing-framework's
   * own finding (2026-09-02) confirmed drafting was 100% platform-
   * agnostic before this field existed, always producing one generic
   * "email cover letter" shape regardless of whether the real platform
   * wants a marketplace proposal (Catalant), a single "why are you a
   * fit" pitch (GoFractional), a traditional cover letter + resume
   * upload (Indeed), or a handful of short form-field answers with no
   * real cover letter at all (LinkedIn Easy-Apply-style). Omitted
   * (existing/legacy drafts, or a platform gigradar has no specific
   * knowledge of) means "cover-letter" — today's original, universal
   * shape, byte-identical to before this field existed. The field name
   * stays `coverText` regardless of format (never renamed) — for
   * `"proposal"`/`"why-fit"` it holds that format's own primary text;
   * for `"form-fields"` it's typically empty and `answers` carries
   * everything.
   */
  format?: DraftFormat;
  /**
   * resume-store-multi-resume-and-tailoring story. Which `ResumeRecord.id`
   * (from `ApplyProfileConfig.resumes`) `generateDraft()` actually used for
   * this draft -- undefined means either no resume was on file at all, or
   * (legacy drafts predating this field) the resume selection was never
   * tracked. Lets the review UI show "drafted using: <label>" and lets a
   * regeneration re-select the SAME resume by default instead of silently
   * falling back to the first one.
   */
  resumeId?: string;
  /** PANT-1840: why `resumeId` was chosen ("rule 2 matched the title: /\\bai\\b/"), stamped when the draft is staged. */
  resumeReason?: string;
  /** Imported career passages provided to the draft model. */
  profileEvidence?: Array<{ source: string; passage: string; offset: number }>;
  /** Passage used to select a stored resume by matching document bytes. */
  resumeChoiceEvidence?: { source: string; passage: string; offset: number };
  /**
   * PANT-2012: what the career knowledge graph said about the listing's
   * requirements. `direct` may be claimed, `crossKnowledge` only framed as
   * transferable, and `unknown` was neither claimed nor stated as a lack.
   */
  careerGraph?: {
    direct: string[];
    crossKnowledge: Array<{ from: string; to: string; rationale: string }>;
    unknown: string[];
  };
  /**
   * so-07: what asking Sosia found, stamped only when `Config.sosia` is
   * enabled. The draft is GigRadar's own either way; `note` says when Sosia
   * could not be asked. The differences themselves are in `sosia_differences`.
   */
  sosia?: { asked: number; differences: number; note?: string };
}

/**
 * platform-aware-application-drafting epic. See `DraftContent.format`'s
 * own doc comment for what each value means. Deliberately a closed,
 * small enum rather than free text — `generateDraft()` branches its
 * PROMPT WORDING (never its output schema) on this value, and the
 * review UI branches its section label the same way; an open-ended
 * string would defeat both.
 */
export type DraftFormat = "cover-letter" | "proposal" | "why-fit" | "form-fields";

/** The gate's verdict on a single gig — always explainable. */
export interface MatchResult {
  gig: Gig;
  pass: boolean;
  /** Why it passed or failed — one human-readable reason per checked rule. */
  reasons: string[];
  /** 0..1 fit score for ranking the passers. */
  score: number;
  /**
   * GREEN/YELLOW/RED role-area classification from matching/tiering.ts.
   * Optional (wrapped-in, not required) rather than a plain field because
   * gate() itself has no opinion on role-area fit and still returns a fully
   * valid MatchResult on its own — tiering is a second, independent
   * classification pass the runner merges in afterward (see apply/runner.ts),
   * not part of the gate's pass/fail verdict. Also mirrored onto
   * `gig.tier` — see that field's doc for why.
   */
  tier?: Tier;
  /** rate-band-match-quality epic — same mirrored-onto-gig convention as `tier` above; see `Gig.matchBand`'s own doc comment. */
  matchBand?: MatchBand;
  /**
   * Every `EngagementProfile.id` this gig cleared (rate + hours), NOT just
   * the first one tried — a gig can legitimately satisfy several profiles
   * at once (e.g. both "Fractional/contract" and a separate
   * "Contract-to-hire" profile). Empty when `pass` is false because it
   * failed on engagement type/rate specifically (still possibly non-empty
   * alongside a `pass: false` if it cleared a profile's rate but failed a
   * DIFFERENT, non-profile check like role/skill fit — see gate.ts). Also
   * mirrored onto `gig.matchedProfileIds` for persistence, same pattern as
   * `tier` above.
   */
  matchedProfiles: string[];
}

// ---------------------------------------------------------------------------
// Unified inbox (PANT-3193, #601): email and every portal's messages, project
// invites and application status changes in one normalized shape and one
// store (src/lib/store/unified-inbox.ts). Nothing here carries a cookie, a
// token or a storageState value; the store keeps only these fields.

/** Where a thread came from: the owner's mail, or a platform id (`PlatformDescriptor.id`). */
export type UnifiedInboxSource = "email" | (string & {});

export type UnifiedInboxCategory =
  | "direct-message"
  | "project-invite"
  | "interview-scheduling"
  | "status-update"
  | "board-listing"
  | "fyi";

export type UnifiedInboxUrgency = "high" | "normal" | "low";

/** The owner's triage state. `snoozed` returns to `needs-action` once `snoozedUntil` passes. */
export type UnifiedInboxTriage = "needs-action" | "waiting" | "snoozed" | "done";

export interface UnifiedInboxMessage {
  /** The platform's (or the mailbox's) own id for the message; repeated sweeps are idempotent on it. */
  externalMessageId: string;
  sender: string;
  /** ISO datetime the message was sent or received. */
  sentAt: string;
  direction: "inbound" | "outbound";
  /** Short text as the page or the mail shows it; never a full body. */
  excerpt?: string;
  deepLink?: string;
}

export interface UnifiedInboxThread {
  source: UnifiedInboxSource;
  /** `AccountConfig.id` for a platform, the mailbox address for email. */
  accountId: string;
  externalThreadId: string;
  /** Who the thread is with (the latest inbound sender, as the page shows it). */
  sender: string;
  subject?: string;
  category: UnifiedInboxCategory;
  urgency: UnifiedInboxUrgency;
  unread: boolean;
  /** Where the thread opens on the platform (or in the mail client). */
  deepLink: string;
  messages: UnifiedInboxMessage[];
  gigKey?: string;
  applicationId?: string;
  personId?: string;
}

/** A project or job invite a platform shows outside its message threads. Stored as a `project-invite` thread. */
export interface PlatformInvite {
  externalInviteId: string;
  title: string;
  company?: string;
  sender?: string;
  /** ISO datetime the invite arrived. */
  receivedAt: string;
  /** ISO datetime to respond by, when the platform says. */
  respondBy?: string;
  deepLink: string;
  unread?: boolean;
  urgency?: UnifiedInboxUrgency;
  gigKey?: string;
}
