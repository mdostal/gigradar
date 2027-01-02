import { ScamScreenSchema } from "./scam-screen.js";
import { HiringPostsSchema } from "./hiring-posts.js";
import { TwoForTodaySchema } from "./two-for-today.js";
import { APPLICATION_STAGES } from "../store/application-stages.js";
import { ContentConfigSchema } from "../content/schema.js";
import { ACCOUNT_SIGN_IN_METHODS } from "../accounts/sign-in.js";
import { ASSESSMENT_KINDS } from "../assessments/kinds.js";
import { BROKER_REF_PATTERN, PORTUNUS_REF } from "./secret-fields.js";
import { ROLE_FAMILIES } from "../apply/role-families.js";
import { NOTIFICATION_KINDS, NOTIFICATION_MODES } from "../notify/policy.js";
import { workdaySettingsProblem } from "../sources/workday-settings.js";
// zod schema for `Config` (src/lib/types.ts) — the source of truth this file
// mirrors field-for-field. Keep the two in sync by hand; there's no
// codegen step. `roleArea` and `schedule` are `.optional()` — never
// `.default()` and never coerced — because their omission is a MEANINGFUL,
// valid state (see types.ts's doc comments: no roleArea => every gig tiers
// "yellow", the correct do-nothing default, not an error condition).
import { z } from "zod";
import { isValidTimeZone } from "../apply/zoned-time.js";

/**
 * Which config keys this build knows. `list_apply_batch` returns it as
 * `core.configSchema`, so a run can tell that the build that answers does not
 * know a setting the run needs. Raise it by one whenever a key is added, at
 * any depth: older builds refuse or drop that key. Version 1 is every key up
 * to 2026-12-28; a build without this constant returns no `core` at all.
 * Two branches that each add a key both take the same next number. The second
 * one to merge takes the number after it, and lists its keys there; otherwise
 * two builds that know different keys give the same number.
 * config-schema-version.test.ts fails until the number and its key list are raised.
 */
export const CONFIG_SCHEMA_VERSION = 11;

const ClockTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour time such as 09:00");

const HomeBaseSchema = z.object({
  zip: z.string().regex(/^\d{5}(?:-\d{4})?$/).optional(),
  city: z.string(),
  lat: z.number(),
  lng: z.number(),
});

/** Mirrors `Profile` in src/lib/types.ts. */
export const ProfileSchema = z.object({
  name: z.string(),
  roles: z.array(z.string()),
  skills: z.array(z.string()),
  timezone: z.string(),
  homeBase: HomeBaseSchema.optional(),
});

/** Mirrors `EngagementType` in src/lib/types.ts. */
export const EngagementTypeSchema = z.enum(["contract", "fractional", "contract-to-hire", "full-time"]);

/**
 * Mirrors `EngagementProfile` in src/lib/types.ts. `maxHours`/
 * `maxHoursAtHighRate` are required only when `rateUnit === "hour"` — see
 * that field's doc comment — enforced here via `.refine()` since zod's
 * object shape alone can't express a conditional-on-a-sibling-field
 * requirement.
 */
export function engagementProfileSchema<Floor extends z.ZodType>(privateFloor: Floor) {
  return z.object({
    id: z.string().min(1),
    label: z.string().min(1),
    types: z.array(EngagementTypeSchema).min(1),
    minRate: z.number(),
    privateFloor,
    askRate: z.number().positive().optional(),
    highRate: z.number(),
    maxHours: z.number().optional(),
    maxHoursAtHighRate: z.number().optional(),
    rateUnit: z.enum(["hour", "year"]),
  }).refine((p) => p.rateUnit !== "hour" || (p.maxHours !== undefined && p.maxHoursAtHighRate !== undefined), {
    message: 'maxHours and maxHoursAtHighRate are required when rateUnit is "hour"',
  });
}

export const PrivateFloorSchema = z.number().nonnegative();
export const EngagementProfileSchema = engagementProfileSchema(PrivateFloorSchema.optional());

/** Mirrors `Needs` in src/lib/types.ts — every field here is required (the gate's hard constraints). */
export const NeedsSchema = z.object({
  engagementProfiles: z.array(EngagementProfileSchema).min(1),
  freshStageOnly: z.boolean(),
  remoteOnly: z.boolean(),
  locations: z.array(z.string().min(1)).optional(),
  radiusMiles: z.number().positive().optional(),
});

/**
 * Mirrors `RoleAreaConfig` in src/lib/types.ts. All three keyword lists are
 * required WITHIN this object — but the object itself is optional on
 * `Config` (see ConfigSchema below). There is deliberately no "yellow"
 * list: yellow is the unmatched fallback tier, never something configured.
 */
export const RoleAreaConfigSchema = z.object({
  coreTitles: z.array(z.string()),
  keywords: z.array(z.string()),
  redKeywords: z.array(z.string()),
});

/**
 * Mirrors `TierScoringMode` in src/lib/types.ts (customizable-tier-scoring
 * epic). Each numeric-threshold variant is `.refine()`d so the "high"
 * cutoff (`green`/`greenPercentile`) can never be configured LOWER than
 * the "low" one (`yellow`/`yellowPercentile`) — a config the UI should
 * never accept, since green would then be unreachable before yellow.
 */
export const TierScoringModeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("keyword") }),
  z
    .object({ kind: z.literal("score-threshold"), green: z.number().min(0).max(1), yellow: z.number().min(0).max(1) })
    .refine((m) => m.green >= m.yellow, { message: "green threshold must be >= yellow threshold" }),
  z
    .object({ kind: z.literal("percentile"), greenPercentile: z.number().min(0).max(100), yellowPercentile: z.number().min(0).max(100) })
    .refine((m) => m.greenPercentile >= m.yellowPercentile, { message: "greenPercentile must be >= yellowPercentile" }),
]);

/**
 * Mirrors `GroupConfig.matchQuality` in src/lib/types.ts
 * (rate-band-match-quality epic). Both fields optional — omitted means
 * the documented defaults (15% tolerance, hide out-of-band on), same
 * "omission is a meaningful, valid do-nothing default" pattern every
 * other optional Config field already uses. Owner's own explicit
 * directive: every one of these numbers must be a real, editable
 * setting, never hardcoded — this schema is where that promise is kept.
 */
export const MatchQualityConfigSchema = z.object({
  nearBandTolerancePct: z.number().min(0).max(100).optional(),
  hideOutOfBandByDefault: z.boolean().optional(),
});

/**
 * Mirrors `RankBucketRule` in src/lib/types.ts (rank-buckets epic). All
 * criteria fields optional — a rule with none of them set matches
 * nothing (see matching/rank-bucket.ts's own header comment), never
 * silently rejected here at the schema level, since "not yet configured"
 * is a valid, real state while the owner is still building out a bucket.
 */
export const RankBucketRuleSchema = z.object({
  // Grill-pass fix: "all" is the reserved sentinel dashboard-client.tsx's
  // shared "select" filterKind uses to mean "no filter" -- a bucket
  // literally named "all" (bucket labels are explicitly free-text/
  // owner-named) would be indistinguishable from clearing the filter and
  // could never actually be selected. Case-insensitive since the same
  // collision applies regardless of casing.
  label: z.string().min(1).refine((v) => v.trim().toLowerCase() !== "all", { message: '"all" is reserved and can\'t be used as a bucket name' }),
  description: z.string().optional(),
  minRate: z.number().min(0).optional(),
  maxRate: z.number().min(0).optional(),
  keywords: z.array(z.string()).optional(),
});

const phraseList = z.array(z.string().trim().min(1, "phrases must not be blank")).min(1);

/** Mirrors `DutyFitConfig` in src/lib/types.ts (adjacent-role-fit epic, PANT-4309). */
export const DutyFitConfigSchema = z
  .object({
    enabled: z.boolean(),
    functions: z
      .array(z.object({ label: z.string().trim().min(1), phrases: phraseList, exclude: z.boolean().optional() }).strict())
      .optional()
      .refine((fns) => !fns || new Set(fns.map((f) => f.label.trim().toLowerCase())).size === fns.length, {
        message: "Function labels must be unique within a group",
      }),
    passShare: z.number().min(0).max(1).optional(),
    holdShare: z.number().min(0).max(1).optional(),
    minRequirements: z.number().int().min(1).max(50).optional(),
    minDescriptionChars: z.number().int().min(0).max(20000).optional(),
  })
  .strict()
  .refine((c) => (c.passShare ?? 0.6) >= (c.holdShare ?? 0.3), { message: "passShare must be >= holdShare" });

/**
 * Mirrors `GroupConfig` in src/lib/types.ts (multi-group-architecture
 * epic). `roleArea` stays `.optional()`, same do-nothing-default pattern
 * as the old top-level `Config.roleArea` it replaces.
 */
export const GroupConfigSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  needs: NeedsSchema,
  roleArea: RoleAreaConfigSchema.optional(),
  aiVerify: z.boolean().optional(),
  tierScoring: TierScoringModeSchema.optional(),
  matchQuality: MatchQualityConfigSchema.optional(),
  // Grill-pass fix: bucket labels are used as both a React list key and a
  // <select> option value on the giglist -- two identically-labeled
  // buckets in the same group produce a duplicate-key warning and an
  // ambiguous, unrecoverable selection (the UI can't tell which of the
  // two the owner meant).
  rankBuckets: z
    .array(RankBucketRuleSchema)
    .optional()
    .refine((rules) => !rules || new Set(rules.map((r) => r.label)).size === rules.length, {
      message: "Bucket names must be unique within a group",
    }),
  rankBucketAiOverlay: z.boolean().optional(),
  dutyFit: DutyFitConfigSchema.optional(),
});

/**
 * Mirrors `ApplyProfileConfig` in src/lib/types.ts. Only `email` is
 * required within this object — the object itself is `.optional()` on
 * `Config` (see ConfigSchema below), same "omitted = not configured, not an
 * error" pattern as `RoleAreaConfigSchema`/`schedule`.
 */
/**
 * Mirrors `ResumeRecord` in src/lib/types.ts (resume-store-multi-resume-
 * and-tailoring story).
 */
export const ResumeRecordSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  path: z.string().min(1),
  uploadedAt: z.string(),
});

/** True when `pattern` compiles as a JavaScript regular expression. */
function isValidRegex(pattern: string): boolean {
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
}

/** Mirrors `ResumeRule` in src/lib/types.ts (PANT-1840). */
export const ResumeRuleSchema = z
  .object({
    pattern: z.string().optional(),
    keywords: z.array(z.string()).optional(),
    roleFamily: z.enum(ROLE_FAMILIES).optional(),
    resumeId: z.string().min(1),
    note: z.string().optional(),
  })
  .refine((r) => (r.pattern?.trim() ?? "") !== "" || (r.keywords ?? []).some((k) => k.trim() !== "") || r.roleFamily !== undefined, {
    message: "a resume rule needs a title pattern, a role family or at least one keyword",
  })
  .refine((r) => r.pattern === undefined || r.pattern.trim() === "" || isValidRegex(r.pattern), {
    message: "the title pattern is not a valid regular expression",
    path: ["pattern"],
  });

const bookingUrl = z.url({ protocol: /^https?$/ }).max(2000);

export const ApplyProfileConfigSchema = z.object({
  genericClosers: z.array(z.string().trim().min(1)).optional(),
  bookingUrl: bookingUrl.optional(),
  meetingBookingUrls: z.record(z.string(), bookingUrl).optional(),
  proposedMeetingTimes: z.array(z.iso.datetime({ offset: true })).max(10).optional(),
  email: z.string(),
  phone: z.string().optional(),
  linkedInUrl: z.string().optional(),
  headline: z.string().optional(),
  /** PANT-2816: `static` keeps `headline` on every tailored resume; `aligned` (the default) lets a career title that fits the listing better replace it. */
  headlineMode: z.enum(["static", "aligned"]).optional(),
  bio: z.string().optional(),
  rateAnchor: z.number().optional(),
  /** resume-store-multi-resume-and-tailoring story: replaces the old single `resumePath` field with a keyed/versioned list -- see ResumeRecord's own doc comment in types.ts. A pre-existing config.json with the old flat `resumePath` field is migrated into a one-entry list on read (config/load.ts's migrateApplyProfileResumes()) before this schema ever sees it. */
  resumes: z.array(ResumeRecordSchema).optional(),
  /** PANT-1840: ordered role-to-resume rules, first match wins. */
  resumeRules: z.array(ResumeRuleSchema).optional(),
  /** PANT-1840: the resume used when no rule matches. */
  defaultResumeId: z.string().optional(),
  /** career-documents epic, persisted-links story: portfolio/GitHub/personal-site links, generalizing linkedInUrl (kept unchanged). */
  links: z.array(z.string()).optional(),
  /** PANT-2813: tailored resumes in the apply loop, see `ResumeTailoringConfig` in types.ts. */
  tailoring: z.object({
    enabled: z.boolean(),
    minDescriptionChars: z.number().int().min(0).optional(),
    template: z.enum(["classic", "compact"]).optional(),
  }).optional(),
});

/** Mirrors `SourceConfig` in src/lib/types.ts. `settings` is intentionally opaque — never raw secrets. `kind` absent (every hand-written adapter) is today's behavior, byte-identical (llm-custom-sources epic). */
export const SourceConfigSchema = z.object({
  assumeEngagementType: EngagementTypeSchema.optional(),
  id: z.string(),
  enabled: z.boolean(),
  kind: z.enum(["custom-llm", "gmail-digest", "imap-mailbox", "workday"]).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
  /** multi-group-architecture epic — see SourceConfig.groupIds's own doc comment in types.ts. Omitted = every group. */
  groupIds: z.array(z.string()).optional(),
}).superRefine((source, ctx) => {
  // A Workday source names its board by tenant host and site id (#563).
  const problem = source.kind === "workday" ? workdaySettingsProblem(source.settings) : undefined;
  if (problem) ctx.addIssue({ code: "custom", message: problem, path: ["settings"] });
}).refine(
  // An IMAP mailbox's app password is a secret: config.json may only name the env var that holds it (#294).
  (source) => source.kind !== "imap-mailbox" || source.settings?.imapPassword === undefined ||
    (typeof source.settings.imapPassword === "string" && (/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(source.settings.imapPassword) || PORTUNUS_REF.test(source.settings.imapPassword))),
  { message: 'An IMAP mailbox\'s imapPassword must be an "env:VAR_NAME" reference or "portunus:name", never the password itself.', path: ["settings", "imapPassword"] },
);

/**
 * Mirrors `Config` in src/lib/types.ts exactly. `roleArea`, `schedule`,
 * `applyProfile`, `autoDraftOnScan`, `notifyOnGreenMatch`, and
 * `autoPrepOnApply` MUST stay `.optional()` — see the file-level comment
 * above and types.ts's doc comments for why defaulting or requiring them
 * would be wrong.
 */
/** Mirrors `Tier` in src/lib/types.ts (matching/tiering.ts's own green/yellow/red). */
const TierSchema = z.enum(["green", "yellow", "red"]);

/**
 * Mirrors `AutoFireRuleConfig` in src/lib/types.ts
 * (graduated-auto-fire-trust epic). `minApprovals`/`dailyCap` floors of 1
 * match that story's own design decision — a rule that could "graduate" at
 * 0 approvals or fire unboundedly per day defeats the whole point of a
 * trust threshold.
 *
 * `groupId` (group-aware-auto-fire-trust story) is `.optional()` — omitted
 * means "any group," byte-identical to every rule configured before this
 * field existed. See `AutoFireRuleConfig`'s own doc comment in types.ts.
 */
export const AutoFireRuleConfigSchema = z.object({
  sourceId: z.string().min(1),
  tier: TierSchema,
  groupId: z.string().min(1).optional(),
  enabled: z.boolean(),
  minApprovals: z.number().int().min(1),
  dailyCap: z.number().int().min(1),
});

/**
 * Mirrors `Config["autoFire"]` in src/lib/types.ts. Like `applyProfile`/
 * `autoDraftOnScan`/`notifyOnGreenMatch` above, `autoFire` itself MUST stay
 * `.optional()` -- its omission means auto-fire never runs at all for
 * anything, the correct do-nothing default (see types.ts's doc comment).
 * `killSwitch` is independently `.optional()` inside it for the same
 * reason: omitted/false are behaviorally identical (normal operation).
 */
export const AutoFireConfigSchema = z.object({
  killSwitch: z.boolean().optional(),
  killSwitchSetBy: z.enum(["owner", "agent"]).optional(),
  killSwitchSetAt: z.string().min(1).optional(),
  rules: z.array(AutoFireRuleConfigSchema),
});

const SubmitModeSchema = z.enum(["manual", "on-approval", "graduated", "auto"]);
const MissingInfoSettingSchema = z.enum(["block", "allow"]);

/** Mirrors `SubmitPolicyConfig` in src/lib/types.ts. `submitPolicy` itself stays `.optional()` on ConfigSchema: omitted means "graduated" everywhere (a new install's first save writes "manual": saveConfig()). */
export const SubmitPolicySchema = z
  .object({
    default: SubmitModeSchema,
    overrides: z
      .array(
        z
          .object({
            sourceId: z.string().min(1).optional(),
            tier: TierSchema.optional(),
            groupId: z.string().min(1).optional(),
            mode: SubmitModeSchema,
            dailyCap: z.number().int().min(1).optional(),
          })
          .strict()
          .refine(({ sourceId, tier, groupId }) => sourceId !== undefined || tier !== undefined || groupId !== undefined, {
            message: "Select at least one source, tier or group",
          }),
      )
      .optional(),
    dailyCap: z.number().int().min(1).optional(),
    autoTiers: z.array(TierSchema).min(1).optional(),
    requireInBand: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    eligibleLevels: z
      .object({ graduated: z.array(z.string().min(1)).optional(), auto: z.array(z.string().min(1)).optional() })
      .strict()
      .optional(),
    missingInfo: z
      .object({
        tier: MissingInfoSettingSchema.optional(),
        fitScore: MissingInfoSettingSchema.optional(),
        draft: MissingInfoSettingSchema.optional(),
        pay: MissingInfoSettingSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const HH_MM_REGEX = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;

export const PlatformRateLimitSchema = z
  .object({
    perDay: z.number().int().min(0),
    reserveBuffer: z.number().int().min(0).optional(),
    resetWindow: z.enum(["rolling-24h", "utc-day"]).optional(),
  })
  .strict();

export const ApplyPacingConfigSchema = z
  .object({
    dailyTarget: z.number().int().min(1).max(500).optional(),
    levelCeilings: z.record(z.string().min(1), z.number().int().min(0).max(500)).optional(),
    runsPerDay: z.number().int().min(1).max(12).optional(),
    spreadAcrossRuns: z.boolean().optional(),
    carryoverUnused: z.boolean().optional(),
    runAfterScan: z.boolean().optional(),
    slotTimes: z.array(z.string().regex(HH_MM_REGEX)).min(1).max(12).optional(),
  })
  .strict();

export const ApplyRankingConfigSchema = z
  .object({
    rescoreBeforeApply: z.boolean().optional(),
    freshnessBoostHours: z.number().min(0).max(168).optional(),
    fitWeight: z.number().min(0).max(10).optional(),
    payWeight: z.number().min(0).max(10).optional(),
    freshnessWeight: z.number().min(0).max(10).optional(),
    payAnchorAnnual: z.number().positive().optional(),
    staleDecayAfterDays: z.number().min(0).max(365).optional(),
    evictAfterDays: z.number().min(1).max(365).optional(),
    minFitScore: z.number().min(0).max(1).optional(),
    evictRedAndOutOfBand: z.boolean().optional(),
  })
  .strict();

/**
 * Mirrors `ApplyConfig` in src/lib/types.ts: how the apply queue is ranked,
 * paced, and drained (src/lib/apply/queue.ts, src/lib/apply/pacing.ts).
 * `rateLimits` is keyed by platform id; `perDay: 0` switches a platform off.
 * Omitted => the built-in defaults.
 */
export const CompanyApplyCapSchema = z.object({
  maxApplications: z.number().int().positive(),
  windowDays: z.number().int().positive().max(3650),
  cooldownDays: z.number().int().positive().max(3650).optional(),
  note: z.string().optional(),
  sourceUrl: z.url({ protocol: /^https?$/ }).optional(),
}).strict();

/** Mirrors `CompanySlotBudgetConfig` in src/lib/types.ts (#434). */
export const CompanySlotBudgetConfigSchema = z.object({
  enabled: z.boolean().optional(),
  holdbackHours: z.number().min(0).max(168).optional(),
  reserveBestFitSlots: z.number().int().min(0).max(10).optional(),
  immediateReleaseFitScore: z.number().min(0).max(1).optional(),
  defaultMaxOpenPerCompany: z.number().int().min(1).max(20).optional(),
  autoPromoteWaitlisted: z.boolean().optional(),
}).strict();

/**
 * Mirrors `ResearchGateConfig` in src/lib/types.ts (PANT-2754): whether
 * public research on the employer/listing (or funding program) must exist
 * before applying. See src/lib/research/public-info.ts.
 */
export const RESEARCH_GATE_MODES = ["off", "advisory", "required"] as const;
export const ResearchGateConfigSchema = z.object({
  applicationsMode: z.enum(RESEARCH_GATE_MODES).default("required"),
  fundingOutreachMode: z.enum(RESEARCH_GATE_MODES).default("required"),
  cacheTtlHours: z.number().int().min(1).max(720).default(168),
  maxFollowLinks: z.number().int().min(0).max(10).default(4),
}).strict();

export const SCAM_ALERTS_MODES = ["warn", "block-confirmed"] as const;
export const ScamAlertsConfigSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(SCAM_ALERTS_MODES).default("warn"),
  rdapEnabled: z.boolean().default(true),
  rdapTimeoutMs: z.number().int().min(200).max(30_000).default(4000),
  youngDomainDays: z.number().int().min(1).max(3650).default(180),
  highRiskDomainDays: z.number().int().min(1).max(3650).default(90),
}).strict();

const inclusion = z.enum(["include", "exclude"]);
const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const levelTerms = z.array(z.string().trim().min(1)).optional();

// The MCP edit schema also accepts a masked threshold until sectionUpdate restores it.
export function priorityLevelsSchema<T extends z.ZodTypeAny>(threshold: T) {
  const level = z.object({
    id: z.string().regex(KEBAB_CASE),
    label: z.string().trim().min(1).max(40),
    turnGroup: z.string().regex(KEBAB_CASE).optional(),
    engagement: z.object({
      types: z.array(EngagementTypeSchema).min(1),
      unknownType: inclusion,
    }).strict().optional(),
    rate: z.object({
      atLeast: threshold,
      unit: z.enum(["hour", "year"]),
      compareAt: z.enum(["min", "upper-mid", "max"]).optional(),
    }).strict().optional(),
    unbanded: inclusion.optional(),
    titleKeywords: levelTerms,
    descriptionKeywords: levelTerms,
    groupIds: levelTerms,
  }).strict();
  return z.array(level).max(10).refine(
    (levels) => new Set(levels.map((entry) => entry.id)).size === levels.length,
    "Priority level ids must be unique",
  );
}

export const ApplyConfigSchema = z
  .object({
    priorityLevels: priorityLevelsSchema(PrivateFloorSchema).optional(),
    unleveled: z.enum(["drain-last", "hold"]).optional(),
    payNotPostedBefore: z.string().optional(),
    queueFill: z.object({
      enabled: z.boolean(),
      levels: z.array(z.string()).optional(),
      perRun: z.number().int().min(1).max(1000).optional(),
      includePayNotPosted: z.boolean().optional(),
    }).strict().optional(),
    payCheck: z.object({
      hourlyAbove: z.number().positive().optional(),
      monthlyAbove: z.number().positive().optional(),
      annualAbove: z.number().positive().optional(),
    }).strict().optional(),
    stuckAfterMinutes: z.number().int().min(1).optional(),
    stuckLeaseMinutes: z.number().int().positive().optional(),
    stuckAutoAbandonDays: z.number().int().positive().optional(),
    stuckAbandonReasons: z.array(z.string().trim().min(1)).optional(),
    defaultCompanyCap: CompanyApplyCapSchema.optional(),
    stuckSlotHoldHours: z.number().int().positive().optional(),
    companyCaps: z.record(z.string().trim().min(1), CompanyApplyCapSchema).optional(),
    useBuiltInCompanyCaps: z.boolean().optional(),
    companySlots: CompanySlotBudgetConfigSchema.optional(),
    rateLimits: z.record(z.string().min(1), PlatformRateLimitSchema).optional(),
    maxAttempts: z.number().int().min(1).optional(),
    tailorResumePerApplication: z.boolean().optional(),
    dailyDrainTime: z.string().regex(HH_MM_REGEX).optional(),
    pacing: ApplyPacingConfigSchema.optional(),
    ranking: ApplyRankingConfigSchema.optional(),
    unknownPay: z.enum(["neutral", "lowest"]).optional(),
  })
  .strict();

export const ApplicationDueConfigSchema = z.object({
  nudgeAfterDays: z.number().int().min(0).max(3650).optional(),
  ghostAfterDays: z.number().int().min(0).max(3650).optional(),
  closeWhenPostingCloses: z.boolean().optional(),
  assessmentExpireAfterDays: z.number().int().min(0).max(3650).optional(),
});

/** Mirrors `Config.dailyBrief` in src/lib/types.ts (PANT-1910). */
export const DailyBriefConfigSchema = z
  .object({
    size: z.number().int().min(1).max(50).optional(),
    refreshesPerDay: z.number().int().min(1).max(4).optional(),
    weights: z
      .object({
        pay: z.number().min(0).optional(),
        fit: z.number().min(0).optional(),
        closing: z.number().min(0).optional(),
      })
      .strict()
      .optional(),
    closingWindowDays: z.number().int().min(1).max(365).optional(),
    carryOverDays: z.number().int().min(0).max(365).optional(),
  })
  .strict();

export const SchedulingPolicySchema = z.object({
  mode: z.enum(["manual", "on-approval", "auto"]).optional(),
  autoSenders: z.array(z.email()).optional(),
  autoStages: z.array(z.enum(APPLICATION_STAGES)).optional(),
  /**
   * Written by saveConfig() while outreach approval is on (PANT-3743). A build
   * that doesn't know approval refuses this key, and so the whole config,
   * instead of sending without asking.
   */
  outreachApproval: z.literal(true).optional(),
}).strict();

/** Mirrors `OutreachApprovalConfig` in src/lib/types.ts (PANT-3743). */
export const OutreachApprovalSchema = z.strictObject({
  enabled: z.boolean(),
  person: z.string().trim().min(1).max(200),
  seat: z.string().trim().min(1).max(100).optional(),
  socket: z.string().startsWith("/", "Use an absolute path"),
  openerFile: z.string().startsWith("/", "Use an absolute path"),
  contractsWithoutApproval: z.boolean().optional(),
});

export const CalendarWritePolicySchema = z.object({
  mode: z.enum(["propose", "dry-run", "auto"]).optional(),
  calendarId: z.string().trim().min(1).optional(),
  defaultDurationMinutes: z.number().int().min(15).max(240).optional(),
  autoHandoffToCardea: z.boolean().optional(),
}).strict();

/** Mirrors `AssessmentPolicy` in src/lib/types.ts (PANT-1966). */
export const AssessmentPolicySchema = z.object({
  maxMinutes: z.number().int().positive().max(10_080).optional(),
  acceptedKinds: z.array(z.enum(ASSESSMENT_KINDS)).optional(),
  requireConversationFirst: z.boolean().optional(),
  exceptions: z.object({
    researchRoles: z.boolean().optional(),
    usesTestedSkills: z.boolean().optional(),
    minHourlyRate: z.number().positive().optional(),
    minAnnualPay: z.number().positive().optional(),
    interestTags: z.array(z.string().trim().min(1)).optional(),
    companies: z.array(z.string().trim().min(1)).optional(),
  }).strict().optional(),
  weekdaysOnly: z.boolean().optional(),
  weekendReply: z.enum(["ask-weekday", "withdraw"]).optional(),
  alternatives: z.array(z.enum(["walkthrough", "system-design", "paid-trial"])).optional(),
}).strict();

/**
 * Mirrors `AccountConfig` in src/lib/types.ts (accounts registry, PANT-1941).
 * `signIn.credentialRef` only ever holds a reference, "env:VAR_NAME" or a
 * secrets-broker "pantheon:<tag selector>" (BROKER_REF_PATTERN); the method
 * itself is a label, never a password.
 */
export const AccountConfigSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "Use lowercase letters, digits and dashes"),
    platform: z.string().min(1),
    label: z.string().optional(),
    handle: z.string().optional(),
    profileUrl: z.url().optional(),
    editUrl: z.url().optional(),
    programs: z
      .array(
        z
          .object({
            name: z.string().min(1),
            joined: z.string().optional(),
            notes: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    sourceIds: z.array(z.string().min(1)).optional(),
    trackerIds: z.array(z.string().min(1)).optional(),
    signIn: z
      .object({
        method: z.enum(ACCOUNT_SIGN_IN_METHODS),
        note: z.string().optional(),
        credentialRef: z
          .string()
          .refine((ref) => /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(ref) || BROKER_REF_PATTERN.test(ref), {
            message: 'Store a reference such as "env:BOARD_PASSWORD" or "pantheon:provider=example-board,kind=password", never the value',
          })
          .optional(),
      })
      .strict()
      .optional(),
    tenants: z
      .array(z.string().trim().toLowerCase().regex(/^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/, 'A Workday tenant host, such as "acme.wd5.myworkdayjobs.com"'))
      .optional(),
    notes: z.string().optional(),
  })
  .strict();

/** ConfigSchema without its cross-field checks, for `.pick()`/`.shape` (zod refuses those on a refined schema). */
/** Mirrors `MarketForensicsConfig` in src/lib/types.ts: the owner's company lists, empty by default. */
const ForensicsCompanyListSchema = z.array(z.string().trim().min(1).max(256)).max(500).optional();
export const MarketForensicsConfigSchema = z
  .object({
    platformHarvesters: ForensicsCompanyListSchema,
    aggregators: ForensicsCompanyListSchema,
    staffingAgencies: ForensicsCompanyListSchema,
  })
  .strict();

// #727: see types.ts's Config.inPerson doc comment.
export const InPersonConfigSchema = z.strictObject({
  area: z.string().trim().min(1).max(200).optional(),
  travelCities: z.array(z.string().trim().min(1).max(200)).max(30).optional(),
  topics: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  eventsPerMonth: z.number().int().min(0).max(60).optional(),
});

export const ConfigObjectSchema = z.object({
  applicationAnalytics: z.object({ minimumApplications: z.number().int().positive() }).optional(),
  inPerson: InPersonConfigSchema.optional(),
  // PANT-3110: see types.ts's Config.platformAliases doc comment.
  platformAliases: z.record(
    z.string().trim().min(1).max(100),
    z.strictObject({
      aliases: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
      hosts: z.array(z.string().trim().min(1).max(253)).max(50).optional(),
    }),
  ).optional(),
  marketForensics: MarketForensicsConfigSchema.optional(),
  profile: ProfileSchema,
  sources: z.array(SourceConfigSchema),
  // multi-group-architecture epic: replaces the old flat needs/roleArea
  // fields. At least one group is always required -- mirrors
  // Needs.engagementProfiles's own existing .min(1) precedent.
  groups: z.array(GroupConfigSchema).min(1),
  schedule: z.string().optional(),
  weeklyReview: z.strictObject({
    day: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM"),
    cdpUrl: z.string().min(1).optional(),
  }).optional(),
  // #661: see types.ts's Config.boardCare doc comment.
  boardCare: z.strictObject({
    enabled: z.boolean().optional(),
    days: z.array(z.enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"])).min(1).optional(),
    dailyMax: z.number().int().positive().max(50).optional(),
    sites: z.record(z.string().min(1), z.strictObject({
      day: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]).optional(),
      paused: z.boolean().optional(),
      skip: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")).optional(),
    })).optional(),
    fixPolicy: z.strictObject({ confirmedFacts: z.enum(["apply", "approve"]).optional() }).optional(),
    freeOnly: z.boolean().optional(),
    facts: z.strictObject({ location: z.string().min(1).optional(), availability: z.string().min(1).optional() }).optional(),
    retiredResumes: z.array(z.string().min(1)).optional(),
  }).optional(),
  applyProfile: ApplyProfileConfigSchema.optional(),
  content: ContentConfigSchema.optional(),
  applicationTerms: z.object({
    hourlyAsk: z.number().positive(),
    hourlyFloor: z.number().positive(),
    annualFloor: z.number().positive(),
    annualAsk: z.number().positive().optional(),
    availableWeeklyHours: z.number().positive().max(168),
  }).refine((terms) => terms.hourlyAsk >= terms.hourlyFloor, {
    path: ["hourlyAsk"],
    message: "Hourly ask must meet the hourly floor",
  }).refine((terms) => terms.annualAsk === undefined || terms.annualAsk >= terms.annualFloor, {
    path: ["annualAsk"],
    message: "Annual ask must meet the annual floor",
  }).optional(),
  autoDraftOnScan: z.boolean().optional(),
  notifyOnGreenMatch: z.boolean().optional(),
  applicationDue: ApplicationDueConfigSchema.optional(),
  trackerStaleAfterHours: z.number().finite().positive().optional(),
  dailyBrief: DailyBriefConfigSchema.optional(),
  // dashboard-redesign story: see types.ts's Config.autoPrepOnApply doc comment.
  autoPrepOnApply: z.boolean().optional(),
  // PANT-3100: see types.ts's Config.ignoreReasons doc comment.
  ignoreReasons: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  autoFire: AutoFireConfigSchema.optional(),
  outbound: z.object({ asciiOnlyDomains: z.array(z.string().trim().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i)).optional() }).optional(),
  // so-07: see types.ts's Config.sosia doc comment.
  sosia: z.object({
    enabled: z.boolean(),
    command: z.array(z.string().min(1)).min(1).optional(),
    timeoutMs: z.number().int().positive().max(60_000).optional(),
    env: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an environment variable name")).optional(),
  }).strict().refine((sosia) => !sosia.enabled || sosia.command !== undefined, {
    message: "needs a command when enabled", path: ["command"],
  }).optional(),
  historyImport: z.object({
    mailPlatforms: z.array(z.object({
      platform: z.string().trim().min(1),
      domains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)*$/)).min(1),
      relay: z.boolean().optional(),
    }).strict()).optional(),
    noisePatterns: z.array(z.string().min(1).refine(isValidRegex, "must be a valid regular expression")).optional(),
  }).strict().optional(),
  submitPolicy: SubmitPolicySchema.optional(),
  schedulingPolicy: SchedulingPolicySchema.optional(),
  outreachApproval: OutreachApprovalSchema.optional(),
  calendarWritePolicy: CalendarWritePolicySchema.optional(),
  assessmentPolicy: AssessmentPolicySchema.optional(),
  apply: ApplyConfigSchema.optional(),
  researchGate: ResearchGateConfigSchema.optional(),
  scamScreen: ScamScreenSchema.optional(),
  hiringPosts: HiringPostsSchema.optional(),
  twoForToday: TwoForTodaySchema.optional(),
  scamAlerts: ScamAlertsConfigSchema.optional(),
  appIcon: z.string().optional(),
  // ui-theme-system epic: see types.ts's Config.uiTheme doc comment.
  uiTheme: z.enum(["radar", "editorial", "terminal", "signal-deck", "signal-desk"]).optional(),
  /**
   * llm-provider-harness epic (supersedes llm-credential-modes' original
   * "oauth-token" kind -- live-tested and found non-functional: a
   * `claude setup-token` value rejected by api.anthropic.com when reused
   * as a bare Bearer credential outside the real `claude` process, see
   * that epic's design-discussion.md). "api-key" (today's only real
   * behavior -- a raw key for `llmProvider` below, sent via the AI SDK)
   * or "claude-code-harness" (drives the local, already-authenticated
   * `claude` CLI directly, via @anthropic-ai/claude-agent-sdk -- no
   * secret value stored or resolved for this kind at all). Absent/
   * undefined means "api-key", byte-identical to every install before
   * this field existed -- see env-store.ts's resolveLlmCredential() and
   * llm-client.ts's createAiSdkModel().
   */
  llmCredentialKind: z.enum(["api-key", "claude-code-harness"]).optional(),
  /**
   * llm-provider-harness epic. Which provider's api-key mode uses --
   * meaningless when llmCredentialKind is "claude-code-harness" (Anthropic-
   * only for now, see design-discussion.md section 3.5). Absent/undefined
   * means "anthropic", byte-identical to every install before this field
   * existed.
   */
  llmProvider: z.enum(["anthropic", "openai", "google"]).optional(),
  chatAutoApproveConfigEdits: z.boolean().optional(),
  // Memory adapter (#255): see types.ts's MemoryConfig. `settings` is opaque
  // here and "env:VAR_NAME" strings in it are stored verbatim.
  memory: z
    .object({
      backend: z.string().min(1),
      plugin: z.string().min(1).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
      timeoutMs: z.number().int().positive().max(60_000).optional(),
    })
    .optional(),
  // Plugin switches (PANT-3931): see types.ts's Config.plugins.
  plugins: z
    .record(
      z.string().regex(/^plugin\.[a-z0-9]+(\.[a-z0-9]+)*$/, "Use a plugins.manifest.json id such as plugin.portunus"),
      z.strictObject({
        enabled: z.boolean().optional(),
        url: z.url({ protocol: /^https?$/ }).refine((u) => !new URL(u).username && !new URL(u).password, "Keep credentials out of the address").optional(),
      }),
    )
    .optional(),
  // Practice lessons through Kuebiko and Cardea (PANT-4336): see types.ts's Config.practice.
  practice: z
    .strictObject({
      cardeaReceptionist: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use the receptionist's slug as Cardea shows it, such as kuebiko-tutor"),
      cardeaToken: z
        .string()
        .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, 'Store a reference such as "env:CARDEA_TOKEN", never the token'),
    })
    .optional(),
  // Events from Cardea (PANT-4785): see types.ts's Config.cardea.
  cardea: z
    .strictObject({
      inboundToken: z
        .string()
        .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, 'Store a reference such as "env:CARDEA_INBOUND_TOKEN", never the token'),
      mustNotSay: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
    })
    .optional(),
  // Urgent texts (PANT-4904): see types.ts's Config.urgentAlerts.
  urgentAlerts: z
    .strictObject({
      enabled: z.boolean(),
      kinds: z.array(z.enum(["offer", "booking-soon", "due-soon", "work-ready", "account-problem", "blocked-run"])).max(6).optional(),
      hours: z
        .strictObject({
          from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour "HH:MM", such as "09:00"'),
          to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour "HH:MM", such as "20:00"'),
        })
        .optional(),
      timeZone: z.string().refine(isValidTimeZone, 'Use an IANA time zone such as "America/Chicago"').optional(),
      send: z
        .strictObject({
          url: z.string().regex(/^https?:\/\//i, "Use the http(s) address Cardea takes alerts on"),
          token: z
            .string()
            .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, 'Store a reference such as "env:CARDEA_ALERT_TOKEN", never the token')
            .optional(),
        })
        .optional(),
      blockedRunMinutes: z.number().int().min(1).max(1440).optional(),
    })
    .optional(),
  // Accounts registry (PANT-1941): see types.ts's Config.accounts.
  accounts: z
    .array(AccountConfigSchema)
    .refine((accounts) => new Set(accounts.map((a) => a.id)).size === accounts.length, {
      message: "Account ids must be unique",
    })
    .optional(),
  // Episodic intake (PANT-2180): see types.ts's EpisodesConfig.
  episodes: z
    .object({
      owner: z
        .object({ names: z.array(z.string().min(1)).optional(), emails: z.array(z.string().min(3)).optional() })
        .optional(),
      circleback: z
        .object({
          apiKey: z
            .string()
            .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, 'Store a reference such as "env:CIRCLEBACK_API_KEY", never the key'),
          enabled: z.boolean().optional(),
        })
        .optional(),
      git: z
        .object({
          repos: z.array(z.object({ path: z.string().min(1), name: z.string().min(1).optional() })),
          authors: z.array(z.string().min(1)),
          days: z.number().int().positive().max(365).optional(),
        })
        .optional(),
    })
    .optional(),
  // Optional error-issue webhook (PANT-3099): see types.ts's Config.notify.
  notify: z
    .object({
      webhookUrl: z
        .string()
        .regex(/^env:[A-Za-z_][A-Za-z0-9_]*$/, "Store a reference such as env:GIGRADAR_WEBHOOK_URL, never the URL")
        .optional(),
      // What may interrupt the person (PANT-4782): see src/lib/notify/policy.ts.
      kinds: z.partialRecord(z.enum(NOTIFICATION_KINDS), z.enum(NOTIFICATION_MODES)).optional(),
      quietHours: z.object({ enabled: z.boolean(), start: ClockTimeSchema, end: ClockTimeSchema }).strict().optional(),
      callsInQuietHours: z.boolean().optional(),
      maxPerDay: z.number().int().min(0).max(50).optional(),
      summaryTime: ClockTimeSchema.optional(),
      sourceDownAfterHours: z.number().int().min(1).max(336).optional(),
      callLeadMinutes: z.number().int().min(1).max(240).optional(),
    })
    .optional(),
  // Career Growth (PANT-2180): see types.ts's CareerGrowthConfig.
  careerGrowth: z
    .object({
      archetypes: z
        .array(
          z.object({
            name: z.string().min(1),
            description: z.string().optional(),
            requirements: z.array(z.object({ name: z.string().min(1), weight: z.number().int().min(1).max(3).optional() })),
          }),
        )
        .optional(),
    })
    .optional(),
});

export const ConfigSchema = ConfigObjectSchema.superRefine((config, ctx) => {
  for (const [index, override] of (config.submitPolicy?.overrides ?? []).entries()) {
    if (override.sourceId && !config.sources.some((source) => source.id === override.sourceId)) {
      ctx.addIssue({ code: "custom", path: ["submitPolicy", "overrides", index, "sourceId"], message: "Select a configured source" });
    }
    if (override.groupId && !config.groups.some((group) => group.id === override.groupId)) {
      ctx.addIssue({ code: "custom", path: ["submitPolicy", "overrides", index, "groupId"], message: "Select a configured group" });
    }
  }
  const levelIds = new Set((config.apply?.priorityLevels ?? []).map((level) => level.id));
  if (config.apply?.payNotPostedBefore !== undefined && !levelIds.has(config.apply.payNotPostedBefore)) {
    ctx.addIssue({ code: "custom", path: ["apply", "payNotPostedBefore"], message: "Select a configured priority level" });
  }
  for (const [index, id] of (config.apply?.queueFill?.levels ?? []).entries()) {
    if (!levelIds.has(id)) {
      ctx.addIssue({ code: "custom", path: ["apply", "queueFill", "levels", index], message: "Select a configured priority level" });
    }
  }
  for (const mode of ["graduated", "auto"] as const) {
    for (const [index, id] of (config.submitPolicy?.eligibleLevels?.[mode] ?? []).entries()) {
      if (!levelIds.has(id)) {
        ctx.addIssue({ code: "custom", path: ["submitPolicy", "eligibleLevels", mode, index], message: "Select a configured priority level" });
      }
    }
  }
});
