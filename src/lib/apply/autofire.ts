import { postingHold } from "../forensics/screen.js";
import { isProfilePaused } from "../profiles/registry.js";
import { activeProfileId, DEFAULT_PROFILE_ID } from "../store/profile-context.js";
import { checkApplicationResearchGate } from "../research/public-info.js";
import { evaluateCompanyCap } from "./company-caps.js";
import { checkCompanySlot } from "./company-slots.js";
import { applicationProblems } from "../outbound/application.js";
// Trust math + the full auto-fire decision tree for the
// graduated-auto-fire-trust epic. See
// .pHive/epics/graduated-auto-fire-trust/docs/design-discussion.md §3.1/§3.3
// for the full rationale: graduation is a PURE COMPUTATION over
// application_drafts/gigs, never a separate stored counter, so it can never
// drift from the real approval history it represents.
//
// This module knows NOTHING about HOW a submission actually happens -- that
// isolation is deliberate (src/lib/submit/adapter.ts's SubmitAdapter
// registry, kept fully independent). evaluateAutoFire() only ever calls
// `adapter.submit(...)` through the registry's opaque interface.
import type { AutoFireDecision, AutoFireRuleConfig, Config, DraftContent, Gig, MatchBand, MissingInfo, MissingInfoKind, MissingInfoSetting, SubmitMode, SubmitRefusal, SubmitRule, Tier } from "../types.js";
import { isPayUnknown } from "../matching/pay-unknown.js";
import { isDutyFitOn, isListingUnread } from "../matching/duty-fit.js";
import { needsPayCheck } from "../matching/comp-detection.js";
import { assignPriorityLevel } from "../matching/priority-level.js";
import { countRecentApplications, getDb, getDraft, getGig, gigsWithRecordedApplication, recordAutoFireDecision, scoreUnscoredGig } from "../store/index.js";
import { privatePayPriority } from "./pay.js";
import type { DatabaseSync } from "node:sqlite";
import type { DbOption } from "../store/index.js";
import { DEFAULT_RESERVATION_MS } from "../store/apply-reservations.js";
import { startedWithoutOutcome, STARTED_WITHOUT_OUTCOME } from "../store/apply-started.js";
import { hasLiveReservation } from "../store/reservation-state.js";
import { getSubmitAdapter } from "../submit/adapter.js";
import { gigTierEntries, passesAutoFit, resolveSubmitDailyCap, resolveSubmitMode, type ResolvedSubmitMode } from "./submit-policy.js";
import { hasUnresolvedPlaceholder, isSelfDisqualifyingNegativeClaim, reviewSentences } from "../content/review.js";

/**
 * Counts every `application_drafts` row for gigs from `sourceId` tiered
 * `tier` that the owner approved: status `'approved'`, or `'submitted'`
 * with an `approved_at` stamp. A draft sent with no approval (the `auto`
 * mode, or one recorded as sent by hand) is not an approval and never
 * counts toward graduation. Never counts `'draft'`/`'rejected'`/`'submitting'`.
 *
 * `opts.groupId` (group-aware-auto-fire-trust story): when set, ALSO
 * requires that gig's OWN `matched_group_tiers[groupId]` equal `tier` --
 * never the flat `gigs.tier` column, which may belong to a different
 * (e.g. primary) group entirely. This is what keeps a group-scoped rule's
 * graduation count isolated to THAT group's own approvals: a gig approved
 * because it was green for group A must never count toward group B's
 * scoped rule, even for the same sourceId+tier pair. Omitted (the default,
 * and every call site that predates this field) keeps counting purely
 * against the flat `gigs.tier` column, byte-identical to before.
 */
export function approvedCount(sourceId: string, tier: Tier, opts: DbOption & { groupId?: string } = {}): number {
  const db = opts.db ?? getDb();
  // Which column decides "was this gig tiered `tier`" -- the flat
  // `gigs.tier` column (byte-identical to before this story) when
  // unscoped, or that SPECIFIC group's own tier when scoped. These are
  // deliberately NOT ANDed together: a group-scoped rule cares about that
  // group's own tier only, regardless of what the (possibly different,
  // e.g. primary) group's flat tier happens to be.
  const tierCondition =
    opts.groupId !== undefined ? `json_extract(gigs.matched_group_tiers, '$.' || :group_id) = :tier` : `gigs.tier = :tier`;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM application_drafts
       JOIN gigs ON gigs.key = application_drafts.gig_key
       WHERE gigs.source_id = :source_id
         AND ${tierCondition}
         AND (application_drafts.status = 'approved'
              OR (application_drafts.status = 'submitted' AND application_drafts.approved_at IS NOT NULL))`,
    )
    .get({ source_id: sourceId, tier, ...(opts.groupId !== undefined ? { group_id: opts.groupId } : {}) }) as { n: number };
  return row.n;
}

/**
 * Finds the configured rule for `(sourceId, tier)`, optionally scoped to
 * `groupId` (group-aware-auto-fire-trust story).
 *
 * - `groupId` omitted: matches ONLY an unscoped rule (`groupId: undefined`)
 *   for the pair -- a caller with no group context can never accidentally
 *   pick up a rule someone explicitly scoped to a specific group. This is
 *   exactly the pre-existing lookup behavior (every rule had no `groupId`
 *   concept at all), so an old call site with no groupId argument is
 *   completely unaffected by this story.
 * - `groupId` given: prefers an EXACT match on `(sourceId, tier, groupId)`;
 *   if none exists, falls back to an unscoped rule for the pair (unscoped
 *   still means "any group," so it applies here too). A rule scoped to a
 *   DIFFERENT groupId never matches, even for the same sourceId+tier.
 */
export function findAutoFireRule(sourceId: string, tier: Tier, config: Config, groupId?: string): AutoFireRuleConfig | undefined {
  const rules = config.autoFire?.rules ?? [];
  if (groupId !== undefined) {
    const exact = rules.find((r) => r.sourceId === sourceId && r.tier === tier && r.groupId === groupId);
    if (exact) return exact;
  }
  return rules.find((r) => r.sourceId === sourceId && r.tier === tier && r.groupId === undefined);
}

/**
 * True once `approvedCount(sourceId, tier, { groupId })` reaches the
 * pair's own `minApprovals` threshold. False (never throws) when no rule
 * is configured for the pair (scoped to `groupId` if given) at all -- an
 * unconfigured pair can never be "graduated". `groupId` omitted matches
 * `findAutoFireRule()`'s own omitted-groupId behavior above (unscoped
 * rules only) -- byte-identical to this function's pre-existing behavior.
 */
export function isGraduated(sourceId: string, tier: Tier, config: Config, opts: DbOption & { groupId?: string } = {}): boolean {
  const rule = findAutoFireRule(sourceId, tier, config, opts.groupId);
  if (!rule) return false;
  return approvedCount(sourceId, tier, opts) >= rule.minApprovals;
}

// ---------------------------------------------------------------------------
// The 4 default checks (design-discussion.md §3.4), each independently
// exported/testable -- mirrors matching/gate.ts's own per-rule-helper style.
// ---------------------------------------------------------------------------

/** Check 1: never fire on anything but green -- stricter than drafting's own tier==="red" guardrail, deliberately: auto-fire is a real-world action. */
export function checkTierIsGreen(tier: Tier | undefined): boolean {
  return tier === "green";
}

/**
 * rate-band-match-quality epic, auto-draft-respects-band story. Sibling
 * check to checkTierIsGreen() above -- tier answers "right kind of role"
 * (keyword-only, no rate awareness), this answers "is the rate actually
 * in range" (matching/match-band.ts's computeMatchBand()). Additive: both
 * must pass, this never replaces the tier check. `undefined` (a gig
 * scanned before this epic shipped, or never re-scanned since) is NOT
 * in-band -- fail CLOSED, the deliberate opposite of dashboard-filter.ts's
 * resolveDisplayBand() (which fails OPEN for the same undefined case,
 * since that backs a display filter where hiding a legitimate historical
 * gig by default is the worse outcome). Automation firing a real
 * submission on stale/unclassified rate data is the worse outcome here --
 * different risk profile, deliberately different default.
 */
export function checkMatchBandInBand(matchBand: MatchBand | undefined): boolean {
  return matchBand === "in-band";
}

const REFUSAL_MARKERS = [/^i cannot/i, /^i can't/i, /^i'm sorry, but i (cannot|can't)/i, /^as an ai/i];

/**
 * Check 2: the generated content isn't empty, isn't suspiciously short, and
 * doesn't look like an LLM refusal/error string that slipped through --
 * catches "the LLM call degraded silently" before it becomes a real,
 * broken application. PANT-2010: it also holds no unfilled placeholder
 * ("[Company Name]", "{{name}}", "TBD") in the cover or any answer, and no
 * sentence that volunteers a lack of experience ("I have no X experience")
 * unless the draft's grounding cites an owner-confirmed `answer:*` source
 * for that exact sentence. Returns one reason per problem; empty means sane.
 */
export function draftContentProblems(content: DraftContent): string[] {
  const problems: string[] = [];
  const text = content.coverText.trim();
  const answers = Object.values(content.answers).map((answer) => answer.trim());
  if (text.length < 40) problems.push("empty or too short");
  if (REFUSAL_MARKERS.some((re) => re.test(text))) problems.push("looks like a refusal");
  if ([text, ...answers].some(hasUnresolvedPlaceholder)) problems.push("contains an unresolved placeholder");
  const confirmed = new Set((content.grounding?.citations ?? [])
    .filter(({ ids }) => ids.some((id) => id.startsWith("answer:")))
    .map(({ question, sentence }) => `${question ?? ""}\u0000${sentence}`));
  if (reviewSentences(content).some(({ question, sentence }) =>
    isSelfDisqualifyingNegativeClaim(sentence) && !confirmed.has(`${question ?? ""}\u0000${sentence}`))) {
    problems.push("states a lack of experience no owner-confirmed answer supports");
  }
  return problems;
}

export function checkDraftContentSanity(content: DraftContent): boolean {
  return draftContentProblems(content).length === 0;
}

/** Check 3: the gig is still 'new' (not applied/archived/ignored) and hasn't gone unavailable_since -- a delisted or already-handled gig must never auto-fire. */
/** PANT-1965: a paywalled gig may be applied to only at the employer's own ATS (`applyUrl`), never through the board. */
export function checkNotPaywalled(gig: { paywalled?: boolean; applyUrl?: string }): boolean {
  return gig.paywalled !== true || (gig.applyUrl ?? "").length > 0;
}

export function checkGigIsFresh(status: string, unavailableSince: string | null): boolean {
  return status === "new" && unavailableSince === null;
}

/** Apply the selected rule's limit to submissions from all sources and channels. */
export function checkDailyCapNotExceeded(rule: AutoFireRuleConfig, now: string, opts: DbOption & { timeZone?: string } = {}): boolean {
  return countRecentApplications(now, opts) < rule.dailyCap;
}

/**
 * group-aware-auto-fire-trust story. Resolves which `(tier, groupId, rule)`
 * `evaluateAutoFire()` should actually run its checks against for `gig`.
 *
 * **The one real precedence decision this story makes** (see
 * `.pHive/epics/group-scoped-automation-fixes/docs/design-discussion.md`
 * §2 and the story's own acceptance criteria -- do not re-litigate it): a
 * gig can be green-tier for SEVERAL of the owner's groups at once
 * (`Gig.matchedGroupTiers`), and more than one of those groups might have
 * its own applicable rule (an explicitly `groupId`-scoped one, or a shared
 * unscoped one that matches every group). Rather than firing on every
 * applicable rule at once (an over-fire risk this is a real-world
 * submission system can't tolerate) or picking one via `matchedGroupTiers`'
 * own object-key order (a plain JS object -- nothing about that order is a
 * deliberate, owner-visible decision), this walks `config.groups` in ITS
 * OWN declared array order -- the exact "first match, in declared order"
 * precedence `matching/tiering.ts`'s `tier()` and `matching/rank-bucket.ts`'s
 * `assignRankBucket()` already use for every other multi-candidate decision
 * in this codebase, and the same order `apply/runner.ts` already treats
 * `groups[0]` as "primary" -- and returns the FIRST group (in that order)
 * that has BOTH a matched tier for this gig AND an ENABLED, applicable
 * rule.
 *
 * A group with an applicable-but-DISABLED rule is skipped in favor of a
 * LATER group's enabled one: an owner who explicitly disabled one group's
 * rule must never silently block a different, already-graduated group's
 * rule from firing -- that would be a real under-fire regression with no
 * visible cause. Only when NO group has an enabled rule does this fall
 * back to the first applicable-but-disabled rule found, so the returned
 * decision still explains itself as "disabled" rather than a generic
 * "no rule configured".
 *
 * A gig with no `matchedGroupTiers` at all (predates the
 * multi-group-architecture epic, or any hand-built test fixture) falls
 * back to EXACTLY the pre-existing single-candidate behavior: one
 * candidate, `groupId: undefined`, tier from the flat `Gig.tier` -- this is
 * what keeps every existing (no-groupId) rule's behavior byte-identical
 * after this story ships, the acceptance criterion this module's own tests
 * regression-test directly.
 */
function resolveAutoFireCandidate(
  gig: Gig,
  config: Config,
): { tier: Tier | undefined; groupId: string | undefined; rule: AutoFireRuleConfig | undefined } {
  const groupTiers = gig.matchedGroupTiers;
  const candidates: { tier: Tier; groupId: string | undefined }[] = [];

  if (groupTiers && Object.keys(groupTiers).length > 0) {
    const seen = new Set<string>();
    for (const g of config.groups ?? []) {
      const t = groupTiers[g.id];
      if (t !== undefined) {
        candidates.push({ tier: t, groupId: g.id });
        seen.add(g.id);
      }
    }
    // Defensive: a groupId stamped on the gig at scan time but no longer
    // present in config.groups (the owner renamed/removed the group since)
    // is still considered -- just after every currently-configured group,
    // in whatever order Object.entries() happens to return, since there is
    // no declared order left to anchor it to.
    for (const [gid, t] of Object.entries(groupTiers)) {
      if (!seen.has(gid)) candidates.push({ tier: t, groupId: gid });
    }
  } else if (gig.tier) {
    candidates.push({ tier: gig.tier, groupId: undefined });
  }

  let firstApplicable: { tier: Tier; groupId: string | undefined; rule: AutoFireRuleConfig } | undefined;
  for (const c of candidates) {
    const rule = findAutoFireRule(gig.sourceId, c.tier, config, c.groupId);
    if (!rule) continue;
    if (rule.enabled) {
      return { tier: c.tier, groupId: c.groupId, rule };
    }
    if (!firstApplicable) firstApplicable = { ...c, rule };
  }
  if (firstApplicable) return firstApplicable;

  // No group had ANY applicable rule -- report using the highest-precedence
  // candidate (if any), so the "no rule configured" reason below still
  // names a real tier/group, matching this function's single-candidate
  // message shape from before this story.
  const fallback = candidates[0];
  return { tier: fallback?.tier, groupId: fallback?.groupId, rule: undefined };
}

// ---------------------------------------------------------------------------
// The full decision tree (design-discussion.md §3.3, steps 0-6). Deliberately
// only ever CHECKS whether a SubmitAdapter is registered (step 4) -- it never
// calls adapter.submit() itself. Actually firing (adapter.submit() +
// markDraftSubmitting()/markDraftSubmitted()/markDraftFailed()) is the
// orchestration layer's job (a later story), which calls this function
// first and only proceeds to fire when the returned decision says so. This
// keeps the decision engine fully independent of "how a submission actually
// happens," matching src/lib/submit/adapter.ts's own isolation.
// ---------------------------------------------------------------------------

/**
 * How the submission would be carried out. `adapter` (the default) needs a
 * registered SubmitAdapter for the gig's source. `agent` is for a caller
 * that submits by other means (an agent filling the form in a browser) and
 * only needs the policy's verdict, so the adapter check is skipped.
 */
export type SubmitChannel = "adapter" | "agent";

/**
 * Which form the application takes (PANT-3141). `draft`: a stored draft is
 * sent, so it must exist and pass the readiness checks. `browser`: an agent
 * fills the form itself and has no stored draft to judge; only what applies
 * to a form fill is checked (the listing, the employer, the caps and the
 * policy), and the adapter check is skipped as for `channel: "agent"`.
 */
export type SubmitRoute = "draft" | "browser";

function refusal(rule: SubmitRule, configKey: string | null, reason: string, missing?: MissingInfoKind): SubmitRefusal {
  return { rule, configKey, reason, ...(missing && { missing }) };
}

/** What each kind of missing information does when the owner has not set it (#657): today's behavior. */
export const DEFAULT_MISSING_INFO: Readonly<Record<MissingInfoKind, MissingInfoSetting>> = { tier: "block", fitScore: "allow", draft: "block", pay: "allow" };

export function missingInfoSetting(config: Config, kind: MissingInfoKind): MissingInfoSetting {
  return config.submitPolicy?.missingInfo?.[kind] ?? DEFAULT_MISSING_INFO[kind];
}

function hasNoTier(gig: Gig): boolean {
  return gigTierEntries(gig).every((e) => e.tier === undefined);
}

function hasNoFitScore(gig: Gig): boolean {
  return gig.matchScore === undefined && Object.keys(gig.matchedGroupScores ?? {}).length === 0;
}

const GRADUATED_NEEDS_TIER = "missing information: no tier. Graduated mode picks its autoFire rule by tier, so the gig must be scored first";
const NO_DRAFT = "no draft exists for this gig";

/**
 * The information this decision lacks (#657), apart from the blocking
 * reasons: no tier, no fit score and unknown pay (in `graduated` and `auto`,
 * the modes that check fit), and no draft (on the `draft` route). Each comes
 * with the owner's setting (`submitPolicy.missingInfo`, DEFAULT_MISSING_INFO
 * when unset). Two cases no setting changes: `graduated` with no tier (its
 * rule is picked by tier), and a missing draft unless an agent fills the
 * form itself (channel `agent`) outside `on-approval` (which needs the
 * owner's approved draft).
 */
export function missingInformation(
  gig: Gig,
  draft: ReturnType<typeof getDraft>,
  config: Config,
  mode: SubmitMode,
  channel: SubmitChannel,
  route: SubmitRoute,
): MissingInfo[] {
  const found: MissingInfo[] = [];
  const owned = (kind: MissingInfoKind, reason: string): MissingInfo =>
    ({ kind, setting: missingInfoSetting(config, kind), configKey: `submitPolicy.missingInfo.${kind}`, reason });
  if (mode === "graduated" || mode === "auto") {
    if (hasNoTier(gig)) {
      found.push(mode === "graduated"
        ? { kind: "tier", setting: "block", configKey: null, reason: GRADUATED_NEEDS_TIER }
        : owned("tier", "missing information: no tier"));
    }
    if (hasNoFitScore(gig)) found.push(owned("fitScore", "missing information: no fit score"));
    if (isPayUnknown(gig)) found.push(owned("pay", "missing information: pay unknown, the listing posts no figure"));
  }
  if (route === "draft" && !draft && mode !== "manual") {
    found.push(channel === "agent" && mode !== "on-approval"
      ? owned("draft", NO_DRAFT)
      : { kind: "draft", setting: "block", configKey: null, reason: NO_DRAFT });
  }
  return found;
}

/** The notes a passing decision carries for the missing information the owner allowed. */
function allowedMissingNotes(missing: MissingInfo[]): string[] {
  return missing.filter((m) => m.setting === "allow")
    .map((m) => `allowed with missing information: ${m.reason.replace(/^missing information: /, "")} (${m.configKey} = allow)`);
}

/** The config key that set the gig's mode: the override that matched, else the policy default. */
function modeKey(resolved: ResolvedSubmitMode, config: Config): string {
  const index = resolved.override ? (config.submitPolicy?.overrides ?? []).indexOf(resolved.override) : -1;
  return index >= 0 ? `submitPolicy.overrides[${index}].mode` : "submitPolicy.default";
}

function ruleKey(rule: AutoFireRuleConfig, config: Config, field: string): string {
  const index = (config.autoFire?.rules ?? []).indexOf(rule);
  return index >= 0 ? `autoFire.rules[${index}].${field}` : `autoFire.rules`;
}

/**
 * PANT-3141: with priority levels configured and `submitPolicy.eligibleLevels`
 * naming levels for this mode, a gig placed in one of them passes the fit
 * check whatever its tier and band. Null when levels do not apply (none
 * configured, or none marked eligible for the mode): the tier checks decide.
 */
function levelEligibility(gig: Gig, config: Config, mode: "graduated" | "auto"): { eligible: boolean; levelId: string | null } | null {
  const eligible = config.submitPolicy?.eligibleLevels?.[mode];
  if (!config.apply?.priorityLevels?.length || !eligible?.length) return null;
  const { levelId } = assignPriorityLevel(gig, config);
  return { eligible: levelId !== null && eligible.includes(levelId), levelId };
}

function levelNote(level: { levelId: string | null } | null, mode: "graduated" | "auto"): string {
  if (!level) return "";
  const placed = level.levelId === null ? "the gig is in no priority level" : `priority level "${level.levelId}" is not eligible`;
  return ` (${placed}; submitPolicy.eligibleLevels.${mode})`;
}

/**
 * The tier and rate checks the gig's submit mode applies (#475: the "fit"
 * half of a decision). `graduated`: the winning group's tier is green and
 * its rate in-band. `auto`: passesAutoFit(). `manual` and `on-approval`
 * check no tier: the owner picks the gig. In `graduated` and `auto`, a gig
 * placed in a priority level the owner marked eligible for the mode passes
 * (levelEligibility()).
 */
function tierFitProblems(gig: Gig, config: Config, resolved: ResolvedSubmitMode, missing: MissingInfo[]): SubmitRefusal[] {
  // Missing fit score or pay the owner set to block (#657). Allowed ones are notes on a passing decision.
  const problems: SubmitRefusal[] = missing
    .filter((m) => (m.kind === "fitScore" || m.kind === "pay") && m.setting === "block")
    .map((m) => refusal("missing-info", m.configKey, m.reason, m.kind));
  const noTier = missing.find((m) => m.kind === "tier");
  // adjacent-role-fit (PANT-4309): a group that judges on duties keeps a listing it could not read
  // yet at yellow so it is queued to be read, never refused on its title. That tier is a
  // placeholder, not a judgement, so it never carries a tier-based submit (even when autoTiers or
  // an eligible level would admit yellow). Only applies to groups with dutyFit.enabled.
  if (resolved.mode === "graduated" || resolved.mode === "auto") {
    const unread = unreadDutyFitGroup(gig, config);
    if (unread) {
      problems.push(refusal("fit-tier", `groups.${unread}.dutyFit.minDescriptionChars`,
        `listing not read yet: group "${unread}" judges on duties and the listing's description is too short to judge; save the full listing text first`));
      return problems;
    }
  }
  if (resolved.mode === "graduated") {
    if (noTier) return [refusal("fit-tier", null, noTier.reason, "tier"), ...problems];
    const level = levelEligibility(gig, config, "graduated");
    if (level?.eligible) return problems;
    const { tier, groupId } = resolveAutoFireCandidate(gig, config);
    // `matchBand` is read from the SAME winning group's own
    // `matchedGroupBands` when this decision resolved to a specific group,
    // falling back to the flat `Gig.matchBand` when groupId is undefined.
    const matchBand = groupId !== undefined ? gig.matchedGroupBands?.[groupId] : gig.matchBand;
    const note = levelNote(level, "graduated");
    // Graduated mode's green + in-band is fixed; the only setting that admits other gigs is eligibleLevels.
    if (!checkTierIsGreen(tier)) problems.push(refusal("fit-tier", "submitPolicy.eligibleLevels.graduated", `tier check failed: tier is "${tier ?? "unset"}", not "green"${note}`));
    if (!checkMatchBandInBand(matchBand)) problems.push(refusal("fit-band", "submitPolicy.eligibleLevels.graduated", `match-band check failed: matchBand is "${matchBand ?? "unset"}", not "in-band"${note}`));
  } else if (resolved.mode === "auto") {
    const level = levelEligibility(gig, config, "auto");
    if (level?.eligible || passesAutoFit(gig, config.submitPolicy, resolved.override)) return problems;
    if (noTier) {
      if (noTier.setting === "block") {
        problems.push(refusal("fit-tier", noTier.configKey, `${noTier.reason}${levelNote(level, "auto")}`, "tier"));
        return problems;
      }
      // An unscored gig lacks its band too: allowing no tier accepts that. A band
      // that is known and out of range still refuses when in-band is required.
      const requireInBand = config.submitPolicy?.requireInBand ?? true;
      if (requireInBand && gig.matchBand !== undefined && gig.matchBand !== "in-band") {
        problems.push(refusal("fit-band", "submitPolicy.requireInBand", `auto fit check failed: matchBand is "${gig.matchBand}", not "in-band"`));
      }
      return problems;
    }
    const tiers = (config.submitPolicy?.autoTiers ?? ["green"]).join("/");
    const band = (config.submitPolicy?.requireInBand ?? true) ? " with an in-band rate" : "";
    const scope = resolved.override?.groupId !== undefined ? `group "${resolved.override.groupId}" does not have` : "no group has";
    problems.push(refusal("fit-tier", level ? "submitPolicy.eligibleLevels.auto" : "submitPolicy.autoTiers",
      `auto fit check failed: ${scope} this gig at tier ${tiers}${band}${levelNote(level, "auto")}`));
  }
  return problems;
}

/** The first group the gig sits in that judges on duties and could not read the listing yet (PANT-4309). */
function unreadDutyFitGroup(gig: Gig, config: Config): string | undefined {
  // Only groups the gig is in: matchedGroupTiers also holds a tier for scoped groups whose gate
  // failed, and a duty-fit group the gig never passed must not hold back another group's fit (review R2).
  const inGroups = new Set(gig.matchedGroupIds ?? Object.keys(gig.matchedGroupTiers ?? {}));
  for (const g of config.groups ?? []) {
    if (!inGroups.has(g.id) || !isDutyFitOn(g.dutyFit)) continue;
    if (isListingUnread(gig.description, g.dutyFit)) return g.id;
  }
  return undefined;
}

/** The listing can take an application: fresh, and not behind a paywall. Applies on every route. */
function listingProblems(gig: Gig & { status: string; unavailableSince: string | null }, applied: boolean): SubmitRefusal[] {
  const problems: SubmitRefusal[] = [];
  if (!checkGigIsFresh(gig.status, gig.unavailableSince)) {
    // Applied and ignored are decisions, and an application on record must not
    // be followed by a second one: only the other closed records are told how to reopen.
    const closed = gig.status === "archived" || gig.status === "new";
    problems.push(refusal("fresh", null, `freshness check failed: status="${gig.status}", unavailableSince=${gig.unavailableSince ?? "null"}${
      !closed ? "" : applied ? ". The stored record is closed, and an application is on record for it"
        : ". The stored record is closed. If you see the posting live, reopen it with update_gig_status status=new, then check again"}`));
  }
  // PANT-1965: gigradar never pays a board. A gig whose board required
  // payment to apply goes only to the employer's own ATS, when one is known.
  if (!checkNotPaywalled(gig)) {
    problems.push(refusal("paywall", null, "paywall check failed: the board requires payment to apply and no employer ATS link is known"));
  }
  return problems;
}

/** The draft is ready to send: it exists, is not rejected or in flight, and its text is sane. The `draft` route only. */
function draftProblems(gig: Gig, draft: ReturnType<typeof getDraft>, config: Config, missing: MissingInfo[]): SubmitRefusal[] {
  if (!draft) {
    const noDraft = missing.find((m) => m.kind === "draft");
    return noDraft?.setting === "allow" ? [] : [refusal("draft", noDraft?.configKey ?? null, NO_DRAFT, "draft")];
  }
  const problems: SubmitRefusal[] = [];
  if (draft.status === "rejected" || draft.status === "submitting" || draft.status === "submitted") {
    problems.push(refusal("draft", null, `draft is "${draft.status}"`));
  }
  const content = [...new Set([...draftContentProblems(draft.content), ...applicationProblems(draft.content, gig, config.outbound)])];
  if (content.length > 0) {
    problems.push(refusal("draft", "outbound", `draft content sanity check failed (${content.join("; ")})`));
  }
  return problems;
}

export const BELOW_PAY_FLOOR = "posted pay is below your configured pay floor";

/**
 * Known pay under every private floor that applies refuses on every path
 * (#749), as the apply loop and drafting already do. The figure stays private.
 */
function payFloorProblems(gig: Gig, config: Config): SubmitRefusal[] {
  return privatePayPriority(gig, config) < 0
    ? [refusal("pay-floor", "groups[].needs.engagementProfiles[].privateFloor", BELOW_PAY_FLOOR)]
    : [];
}

/** The draft (on the `draft` route) and the listing are ready: a sane, unsent draft for a fresh gig that is not behind a paywall, with pay not under the private floor. */
function readinessProblems(
  gig: Gig & { key: string; status: string; unavailableSince: string | null },
  draft: ReturnType<typeof getDraft>,
  config: Config,
  route: SubmitRoute,
  missing: MissingInfo[],
  opts: DbOption,
): SubmitRefusal[] {
  const applied = draft?.status === "submitted" || gigsWithRecordedApplication([gig.key], opts).size > 0;
  return [...(route === "draft" ? draftProblems(gig, draft, config, missing) : []), ...listingProblems(gig, applied), ...payFloorProblems(gig, config)];
}

export interface SubmitFit {
  /** True when the gig and its draft pass every fit check its submit mode applies. */
  allowed: boolean;
  /** The fit checks that failed; the same wording evaluateAutoFire() puts in its reasons. */
  reasons: string[];
  /** One per reason: the rule and the config key that controls it (PANT-3141). */
  refusals: SubmitRefusal[];
  /** The missing information found, blocked or allowed (#657). */
  missingInfo: MissingInfo[];
}

/**
 * The "fit" half of a submit decision (#475), apart from the owner's
 * policy: the tier and rate checks the gig's mode applies, and, on the
 * `draft` route, whether a sane, unsent draft exists; on every route, a
 * fresh, unpaywalled listing. Pure: it records nothing, and it answers even
 * when evaluateAutoFire() stopped on a policy reason (manual mode, kill
 * switch, caps) before reaching these checks. Every failure it names is
 * also one evaluateAutoFire() would report, word for word, so a caller can
 * tell the two halves apart.
 */
export function evaluateSubmitFit(
  gigKey: string,
  config: Config,
  opts: DbOption & { route?: SubmitRoute; channel?: SubmitChannel } = {},
): SubmitFit {
  const gig = getGig(gigKey, { db: opts.db });
  if (!gig) {
    const reason = `no such gig: ${gigKey}`;
    return { allowed: false, reasons: [reason], refusals: [refusal("gig", null, reason)], missingInfo: [] };
  }
  const route = opts.route ?? "draft";
  const channel = route === "browser" ? "agent" : opts.channel ?? "adapter";
  const resolved = resolveSubmitMode(gig, config);
  const draft = getDraft(gigKey, { db: opts.db });
  const missing = missingInformation(gig, draft, config, resolved.mode, channel, route);
  const refusals = [
    ...tierFitProblems(gig, config, resolved, missing),
    ...readinessProblems(gig, draft, config, route, missing, { db: opts.db }),
  ];
  return { allowed: refusals.length === 0, reasons: refusals.map((r) => r.reason), refusals, missingInfo: missing };
}

/**
 * Whether the run that reported `started` can still be the one asking, just
 * before its send: it holds the slot (reserveApplySlots() gives none for a
 * gig that is already held back), or, with no daily target and so no
 * slots, it started no longer ago than a slot lasts.
 */
function startedByLiveRun(db: DatabaseSync, gigKey: string, startedAt: string, config: Config, now: string): boolean {
  if (config.apply?.pacing?.dailyTarget) return hasLiveReservation(db, gigKey, now);
  return Date.parse(now) - Date.parse(startedAt) <= DEFAULT_RESERVATION_MS;
}

/**
 * Decides whether `gigKey` should be submitted right now, and WHY either
 * way, under the owner's submit policy (`Config.submitPolicy`, see
 * submit-policy.ts). Every call persists exactly one `autofire_decisions`
 * row via recordAutoFireDecision(), fired or not -- the audit trail is
 * unconditional.
 *
 * Per mode:
 * - `manual`: never fires.
 * - `on-approval`: fires once the draft is `approved`. No tier/band check:
 *   the owner approved this exact draft.
 * - `graduated`: the `autoFire` rule for the pair must exist, be enabled
 *   and have graduated; then green + in-band. Unchanged from before the
 *   policy existed, and what an omitted policy means.
 * - `auto`: fires with no per-draft approval when the gig passes
 *   `passesAutoFit()` (tiers in `autoTiers`, in-band unless turned off).
 *
 * Every mode also needs: the kill switch off, a registered SubmitAdapter
 * (unless `channel: "agent"`), a draft that isn't rejected or already in
 * flight and whose text passes the sanity check, a fresh gig, and the
 * daily cap not reached. With `submitPolicy.dryRun` a passing decision is
 * recorded as not fired, with `dryRun: true`.
 *
 * `route` (#540): `"draft"` (the default) sends a stored draft, so the draft
 * checks apply. `"browser"` is an agent filling the form itself: it implies
 * `channel: "agent"`, skips the draft checks (existence, status, content
 * sanity) and keeps everything that applies to a form fill (fresh listing,
 * paywall, kill switch, mode, caps, dry run). Under `on-approval` the browser
 * route still needs an approved draft, since approval is the mode's rule.
 *
 * When `apply.priorityLevels` are configured, `submitPolicy.eligibleLevels`
 * lists the levels a `graduated` or `auto` submission accepts in place of the
 * tier/band fit; with no levels configured the fit is unchanged.
 *
 * "Check pay" (a flagged, unverified figure) refuses nothing in any mode: a
 * decision that passes, dry run included, carries a "pay unknown" note.
 *
 * Each refusal is returned in `refusals` naming the one rule that refused
 * and the config key that controls it (null for a fixed check).
 */
export function evaluateAutoFire(
  gigKey: string,
  config: Config,
  opts: DbOption & { now?: string; channel?: SubmitChannel; route?: SubmitRoute } = {},
): AutoFireDecision {
  const now = opts.now ?? new Date().toISOString();
  const route = opts.route ?? "draft";
  // A browser fill is an agent's own send: no adapter is involved.
  const channel = route === "browser" ? "agent" : opts.channel ?? "adapter";
  let mode: SubmitMode | undefined;
  let missing: MissingInfo[] | undefined;

  const stop = (refusals: SubmitRefusal[], ruleSnapshot?: AutoFireRuleConfig, notes: string[] = []): AutoFireDecision => {
    const reasons = [...refusals.map((r) => r.reason), ...notes];
    const decision: AutoFireDecision = { gigKey, decidedAt: now, fired: false, reasons, ruleSnapshot, mode, refusals, ...(missing && { missingInfo: missing }) };
    recordAutoFireDecision(decision, { db: opts.db, now });
    return decision;
  };

  // Input validation FIRST, before any policy decision -- autofire_decisions.gig_key
  // has a real FK to gigs(key) (schema.ts), so there is nothing valid to persist a
  // decision against for a gigKey that doesn't exist.
  const stored = getGig(gigKey, { db: opts.db });
  if (!stored) {
    const reason = `no such gig: ${gigKey}`;
    return { gigKey, decidedAt: now, fired: false, reasons: [reason], refusals: [refusal("gig", null, reason)] };
  }
  // A gig never scored is scored first (#749): its mode, tier and fit are judged on the score, not on its absence.
  const gig = scoreUnscoredGig(stored, config, { db: opts.db });

  // Step 0: global kill switch -- stops every mode, checked before anything else.
  if (config.autoFire?.killSwitch === true) {
    return stop([refusal("kill-switch", "autoFire.killSwitch", "kill switch enabled")]);
  }
  // A paused search profile (#660) stops the same way, for that person only.
  const profileId = activeProfileId();
  if (profileId !== DEFAULT_PROFILE_ID && isProfilePaused(profileId)) {
    return stop([refusal("kill-switch", "profiles.status", `search profile "${profileId}" is paused`)]);
  }

  const db = opts.db ?? getDb();
  const work = db.prepare(`SELECT state, lease_until, checkpoint_json FROM stuck_work
    WHERE gig_key=? AND state NOT IN ('submitted','abandoned') ORDER BY id DESC LIMIT 1`).get(gigKey);
  // An application may exist already. The owner-cleared work row is the word of whoever looked for it.
  const startedAt = startedWithoutOutcome(db, gigKey).get(gigKey);
  const unsettled = refusal("started-no-outcome", null, STARTED_WITHOUT_OUTCOME);
  if (work) {
    if (work.state !== "owner-cleared" || String(work.lease_until ?? "") <= now ||
        (work.checkpoint_json && route !== "browser")) {
      if (startedAt && !work.checkpoint_json && !(String(work.lease_until ?? "") > now)) return stop([unsettled]);
      return stop([refusal("parked", null, "Application parked for the owner in the visible tab")]);
    }
    if (config.apply?.pacing?.dailyTarget && !hasLiveReservation(db, gigKey, now)) {
      return stop([refusal("parked", "apply.pacing.dailyTarget", "Reserve a slot before resuming")]);
    }
  } else if (startedAt && !startedByLiveRun(db, gigKey, startedAt, config, now)) {
    return stop([unsettled]);
  }

  const hold = postingHold(gig, config, opts);
  if (hold) return stop([refusal("scam-alert", "scamScreen", hold)]);

  // Step 1: which mode does the owner's policy give this gig?
  const resolved = resolveSubmitMode(gig, config);
  mode = resolved.mode;
  const company = evaluateCompanyCap(gig.company, config, { db: opts.db, now, excludeGigKey: gigKey });
  if (company.reason) return stop([refusal("employer-cap", "apply.companyCaps", company.reason)]);
  // At a budgeted employer only a locked best-fit role fires by itself (#434).
  // An on-approval draft was the owner's own pick, so it is not second-guessed.
  if (mode === "graduated" || mode === "auto") {
    const slot = checkCompanySlot(gigKey, gig.company, config, { db: opts.db, now });
    if (slot.reason) return stop([refusal("employer-slot", "apply.companySlots", slot.reason)]);
  }
  if (mode === "manual") {
    return stop([refusal("mode", modeKey(resolved, config),
      `submit policy is "manual" for this gig (${resolved.from === "override" ? "override" : "policy default"}): nothing is sent automatically`)]);
  }

  const draft = getDraft(gigKey, { db: opts.db });
  missing = missingInformation(gig, draft, config, mode, channel, route);
  const failedChecks: SubmitRefusal[] = [];
  // PANT-2754: public research on the listing/employer. "required" holds the
  // send without a fresh dossier; "advisory" only notes it on the decision.
  const research = checkApplicationResearchGate(gigKey, config, { db: opts.db, now });
  const researchNotes = research.allowed ? research.warnings.slice(0, 2).map((w) => `research: ${w}`) : [];
  if (!research.allowed) {
    failedChecks.push(refusal("research", "researchGate.applicationsMode",
      `research gate (required): ${research.nextStep ?? `missing ${research.missing.join(", ")}`}`));
  }
  let rule: AutoFireRuleConfig | undefined;
  let cap: number | undefined;
  let capKey: string;

  if (mode === "graduated") {
    // Steps 2-4 of the graduated-auto-fire-trust tree: a rule exists, is
    // enabled, and the pair has graduated. resolveAutoFireCandidate() (see
    // its own doc comment above) walks every group this gig matched and
    // picks the first one with an applicable rule, preferring an enabled one.
    const noTier = missing.find((m) => m.kind === "tier");
    if (noTier) return stop([refusal("fit-tier", null, noTier.reason, "tier")]);
    const candidate = resolveAutoFireCandidate(gig, config);
    const { tier, groupId } = candidate;
    rule = candidate.rule;
    if (!rule) {
      return stop([refusal("graduated-rule", "autoFire.rules",
        `no auto-fire rule configured for (${gig.sourceId}, ${tier ?? "unset"}${groupId !== undefined ? `, group "${groupId}"` : ""})`)]);
    }
    if (!rule.enabled) {
      return stop([refusal("graduated-rule", ruleKey(rule, config, "enabled"),
        `auto-fire rule disabled for this (source, tier) pair${rule.groupId !== undefined ? ` (group "${rule.groupId}")` : ""}`)], rule);
    }
    // Scoped to `rule.groupId` -- the WINNING RULE's own configured group
    // (see findAutoFireRule()'s doc comment): a group-scoped rule's count
    // stays isolated to that group's own approvals.
    if (!isGraduated(gig.sourceId, rule.tier, config, { db: opts.db, groupId: rule.groupId })) {
      const count = approvedCount(gig.sourceId, rule.tier, { db: opts.db, groupId: rule.groupId });
      return stop([refusal("graduation", ruleKey(rule, config, "minApprovals"),
        `not yet graduated: ${count}/${rule.minApprovals} approvals${rule.groupId !== undefined ? ` for group "${rule.groupId}"` : ""}`)], rule);
    }
    cap = rule.dailyCap;
    capKey = ruleKey(rule, config, "dailyCap");
    failedChecks.push(...tierFitProblems(gig, config, resolved, missing));
  } else {
    cap = resolveSubmitDailyCap(config.submitPolicy, resolved.override);
    const overrideIndex = resolved.override?.dailyCap !== undefined ? (config.submitPolicy?.overrides ?? []).indexOf(resolved.override) : -1;
    capKey = overrideIndex >= 0 ? `submitPolicy.overrides[${overrideIndex}].dailyCap` : "submitPolicy.dailyCap";
    if (mode === "on-approval") {
      if (draft && draft.status !== "approved") {
        return stop([refusal("approval", modeKey(resolved, config), `submit policy is "on-approval": the draft is "${draft.status}", not yet approved`)]);
      }
      // A browser fill has no draft readiness check to fall back on: under
      // on-approval it still needs the owner's approved draft.
      if (!draft && route === "browser") {
        return stop([refusal("approval", modeKey(resolved, config), `submit policy is "on-approval": no approved draft exists for this gig`)]);
      }
    } else {
      failedChecks.push(...tierFitProblems(gig, config, resolved, missing));
    }
  }

  // Is there anything registered to actually send with? Skipped for a
  // caller that submits by its own means (channel "agent").
  if (channel === "adapter" && !getSubmitAdapter(gig.sourceId)) {
    return stop([refusal("submit-adapter", "sources", `no SubmitAdapter registered for source "${gig.sourceId}"`)], rule);
  }

  failedChecks.push(...readinessProblems(gig, draft, config, route, missing, { db: opts.db }));
  // The daily cap counts observed submissions from every source and channel
  // in the trailing 24h, in every mode.
  if (cap !== undefined && countRecentApplications(now, { db: opts.db, timeZone: config.profile?.timezone }) >= cap) {
    failedChecks.push(refusal("daily-cap", capKey, `daily cap reached (${cap} applications in the last 24h, all sources and channels)`));
  }
  if (failedChecks.length > 0) {
    return stop(failedChecks, rule);
  }

  // Doubtful pay never refuses a send. A decision that passed says so; a refusal does not, as pay is not its cause.
  // Missing information the owner allowed passes with a note, recorded in autofire_decisions (#657).
  const payNotes = [...(needsPayCheck(gig) ? ["pay unknown: the posted figure needs a check"] : []), ...allowedMissingNotes(missing)];
  if (config.submitPolicy?.dryRun === true) {
    const decision = stop([refusal("dry-run", "submitPolicy.dryRun", `dry run: this would have been sent under ${mode}. Nothing was sent. Turn off submitPolicy.dryRun to send.`)], rule, payNotes);
    return { ...decision, dryRun: true };
  }

  // Every check passed -- this decision says FIRE. The caller
  // (submit-runner.ts's attemptSubmit(), or an agent on channel "agent")
  // carries out the submission and the markDraftSubmitting/Submitted/Failed
  // sequence.
  const reasons = [mode === "graduated" ? "all checks passed" : `all checks passed (submit policy: ${mode})`, ...researchNotes, ...payNotes];
  const decision: AutoFireDecision = { gigKey, decidedAt: now, fired: true, reasons, ruleSnapshot: rule, mode, refusals: [], missingInfo: missing };
  const auditDecision = channel === "agent"
    ? { ...decision, fired: false, allowed: true, dailyCap: cap }
    : decision;
  recordAutoFireDecision(auditDecision, { db: opts.db, now });
  return decision;
}
