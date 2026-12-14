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
import type { AutoFireDecision, AutoFireRuleConfig, Config, DraftContent, Gig, MatchBand, SubmitMode, Tier } from "../types.js";
import { countRecentApplications, getDb, getDraft, getGig, recordAutoFireDecision } from "../store/index.js";
import type { DbOption } from "../store/index.js";
import { getSubmitAdapter } from "../submit/adapter.js";
import { passesAutoFit, resolveSubmitDailyCap, resolveSubmitMode } from "./submit-policy.js";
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

const REFUSAL_MARKERS = [
  /^i cannot\b/i,
  /^i can't\b/i,
  /\bi cannot (?:help|generate|write|complete|provide|assist|fulfill)\b/i,
  /\bi'?m sorry,?\s*but i (?:cannot|can't)\b/i,
  /\bas an? (?:ai|language model|llm)\b/i,
];

const META_OR_INTERNAL_MARKERS = [
  /\bi am (?:a |an )?(?:ai|bot|chatbot|language model|llm|virtual assistant|automated)\b/i,
  /\blanguage model\b/i,
  /\bowner'?s words\b/i,
  /\bgigradar\b/i,
  /\bstories\.md\b/i,
  /\bdesk page\b/i,
  /\bnever enter\b/i,
  /\bblend with\b/i,
  /\bdo not invent\b/i,
  /^\s*here is (?:a |the |your )?(?:cover letter|application|response|draft|answer)\b/i,
  /\bbased on the provided (?:resume|profile|information|context|job description)\b/i,
  /\bgenerated by (?:ai|chatgpt|claude|gpt|llm)\b/i,
];

const AI_ISM_MARKERS = [
  /\bdelve(?:s|d|ing)?\s+into\b/i,
  /\brich tapestry\b/i,
  /\ba testament to\b/i,
  /\bin today'?s fast-paced\b/i,
  /\bi am writing to express my (?:keen|enthusiastic|strong) interest\b/i,
  /\bexcited to leverage my\b/i,
  /\bkeen interest in the\b/i,
  /\bthrilled to (?:apply|submit my application)\b/i,
  /\bgame-?changer\b/i,
];

/**
 * Check 2: the generated content isn't empty, isn't suspiciously short, and
 * doesn't look like an LLM refusal/error/meta string or AI-ism that slipped
 * through -- catches "the LLM call degraded silently" before it becomes a
 * real, broken application. Inspects both `coverText` and every entry in
 * `answers`, allows empty `coverText` when `format === "form-fields"` and
 * `answers` has non-empty content, and blocks drafts whose grounding carries
 * `unsourced` or `verbatim` warnings. Returns one reason per problem; empty
 * means sane.
 */
export function draftContentProblems(content: DraftContent): string[] {
  const problems: string[] = [];
  const text = content.coverText.trim();
  const answers = Object.values(content.answers).map((answer) => answer.trim());
  const nonEmptyAnswers = answers.filter((answer) => answer.length > 0);
  const allTexts = [text, ...nonEmptyAnswers].filter((entry) => entry.length > 0);

  if (content.format === "form-fields") {
    if (nonEmptyAnswers.length === 0) problems.push("empty or too short");
  } else if (text.length < 40) {
    problems.push("empty or too short");
  }

  if (allTexts.some((entry) => REFUSAL_MARKERS.some((re) => re.test(entry)))) {
    problems.push("looks like a refusal");
  }
  if (allTexts.some((entry) => META_OR_INTERNAL_MARKERS.some((re) => re.test(entry)))) {
    problems.push("contains AI meta-commentary or internal notes");
  }
  if (allTexts.some((entry) => AI_ISM_MARKERS.some((re) => re.test(entry)))) {
    problems.push("contains AI-ism boilerplate");
  }
  if (allTexts.some(hasUnresolvedPlaceholder)) {
    problems.push("contains an unresolved placeholder");
  }

  const groundingWarnings = content.grounding?.warnings ?? [];
  if (groundingWarnings.some((warning) => warning.reason === "unsourced")) {
    problems.push("grounding check reported unsourced claims");
  }
  if (groundingWarnings.some((warning) => warning.reason === "verbatim")) {
    problems.push("grounding check reported verbatim reuse");
  }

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
export function checkDailyCapNotExceeded(rule: AutoFireRuleConfig, now: string, opts: DbOption = {}): boolean {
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
 */
export function evaluateAutoFire(
  gigKey: string,
  config: Config,
  opts: DbOption & { now?: string; channel?: SubmitChannel } = {},
): AutoFireDecision {
  const now = opts.now ?? new Date().toISOString();
  const channel = opts.channel ?? "adapter";
  let mode: SubmitMode | undefined;

  const stop = (reasons: string[], ruleSnapshot?: AutoFireRuleConfig): AutoFireDecision => {
    const decision: AutoFireDecision = { gigKey, decidedAt: now, fired: false, reasons, ruleSnapshot, mode };
    recordAutoFireDecision(decision, { db: opts.db, now });
    return decision;
  };

  // Input validation FIRST, before any policy decision -- autofire_decisions.gig_key
  // has a real FK to gigs(key) (schema.ts), so there is nothing valid to persist a
  // decision against for a gigKey that doesn't exist.
  const gig = getGig(gigKey, { db: opts.db });
  if (!gig) {
    return { gigKey, decidedAt: now, fired: false, reasons: [`no such gig: ${gigKey}`] };
  }

  // Step 0: global kill switch -- stops every mode, checked before anything else.
  if (config.autoFire?.killSwitch === true) {
    return stop(["kill switch enabled"]);
  }

  // Step 1: which mode does the owner's policy give this gig?
  const resolved = resolveSubmitMode(gig, config);
  mode = resolved.mode;
  if (mode === "manual") {
    return stop([`submit policy is "manual" for this gig (${resolved.from === "override" ? "override" : "policy default"}): nothing is sent automatically`]);
  }

  const draft = getDraft(gigKey, { db: opts.db });
  const failedChecks: string[] = [];
  let rule: AutoFireRuleConfig | undefined;
  let cap: number | undefined;

  if (mode === "graduated") {
    // Steps 2-4 of the graduated-auto-fire-trust tree: a rule exists, is
    // enabled, and the pair has graduated. resolveAutoFireCandidate() (see
    // its own doc comment above) walks every group this gig matched and
    // picks the first one with an applicable rule, preferring an enabled one.
    const candidate = resolveAutoFireCandidate(gig, config);
    const { tier, groupId } = candidate;
    rule = candidate.rule;
    if (!rule) {
      return stop([`no auto-fire rule configured for (${gig.sourceId}, ${tier ?? "unset"}${groupId !== undefined ? `, group "${groupId}"` : ""})`]);
    }
    if (!rule.enabled) {
      return stop([`auto-fire rule disabled for this (source, tier) pair${rule.groupId !== undefined ? ` (group "${rule.groupId}")` : ""}`], rule);
    }
    // Scoped to `rule.groupId` -- the WINNING RULE's own configured group
    // (see findAutoFireRule()'s doc comment): a group-scoped rule's count
    // stays isolated to that group's own approvals.
    if (!isGraduated(gig.sourceId, rule.tier, config, { db: opts.db, groupId: rule.groupId })) {
      const count = approvedCount(gig.sourceId, rule.tier, { db: opts.db, groupId: rule.groupId });
      return stop([`not yet graduated: ${count}/${rule.minApprovals} approvals${rule.groupId !== undefined ? ` for group "${rule.groupId}"` : ""}`], rule);
    }
    cap = rule.dailyCap;
    // `matchBand` is read from the SAME winning group's own
    // `matchedGroupBands` when this decision resolved to a specific group,
    // falling back to the flat `Gig.matchBand` when groupId is undefined.
    const matchBand = groupId !== undefined ? gig.matchedGroupBands?.[groupId] : gig.matchBand;
    if (!checkTierIsGreen(tier)) failedChecks.push(`tier check failed: tier is "${tier ?? "unset"}", not "green"`);
    if (!checkMatchBandInBand(matchBand)) failedChecks.push(`match-band check failed: matchBand is "${matchBand ?? "unset"}", not "in-band"`);
  } else {
    cap = resolveSubmitDailyCap(config.submitPolicy, resolved.override);
    if (mode === "on-approval") {
      if (draft && draft.status !== "approved") {
        return stop([`submit policy is "on-approval": the draft is "${draft.status}", not yet approved`]);
      }
    } else if (!passesAutoFit(gig, config.submitPolicy, resolved.override)) {
      const tiers = (config.submitPolicy?.autoTiers ?? ["green"]).join("/");
      const band = (config.submitPolicy?.requireInBand ?? true) ? " with an in-band rate" : "";
      const scope = resolved.override?.groupId !== undefined ? `group "${resolved.override.groupId}" does not have` : "no group has";
      failedChecks.push(`auto fit check failed: ${scope} this gig at tier ${tiers}${band}`);
    }
  }

  // Is there anything registered to actually send with? Skipped for a
  // caller that submits by its own means (channel "agent").
  if (channel === "adapter" && !getSubmitAdapter(gig.sourceId)) {
    return stop([`no SubmitAdapter registered for source "${gig.sourceId}"`], rule);
  }

  if (!draft) {
    failedChecks.push("no draft exists for this gig");
  } else {
    if (draft.status === "rejected" || draft.status === "submitting" || draft.status === "submitted") {
      failedChecks.push(`draft is "${draft.status}"`);
    }
    const problems = draftContentProblems(draft.content);
    if (problems.length > 0) {
      failedChecks.push(`draft content sanity check failed (${problems.join("; ")})`);
    }
  }
  if (!checkGigIsFresh(gig.status, gig.unavailableSince)) {
    failedChecks.push(`freshness check failed: status="${gig.status}", unavailableSince=${gig.unavailableSince ?? "null"}`);
  }
  // PANT-1965: gigradar never pays a board. A gig whose board required
  // payment to apply goes only to the employer's own ATS, when one is known.
  if (!checkNotPaywalled(gig)) {
    failedChecks.push("paywall check failed: the board requires payment to apply and no employer ATS link is known");
  }
  // The daily cap counts observed submissions from every source and channel
  // in the trailing 24h, in every mode.
  if (cap !== undefined && countRecentApplications(now, { db: opts.db }) >= cap) {
    failedChecks.push(`daily cap reached (${cap} applications in the last 24h, all sources and channels)`);
  }
  if (failedChecks.length > 0) {
    return stop(failedChecks, rule);
  }

  if (config.submitPolicy?.dryRun === true) {
    const decision = stop([`dry run: all checks passed under "${mode}", nothing sent`], rule);
    return { ...decision, dryRun: true };
  }

  // Every check passed -- this decision says FIRE. The caller
  // (submit-runner.ts's attemptSubmit(), or an agent on channel "agent")
  // carries out the submission and the markDraftSubmitting/Submitted/Failed
  // sequence.
  const reasons = mode === "graduated" ? ["all checks passed"] : [`all checks passed (submit policy: ${mode})`];
  const decision: AutoFireDecision = { gigKey, decidedAt: now, fired: true, reasons, ruleSnapshot: rule, mode };
  const auditDecision = channel === "agent"
    ? { ...decision, fired: false, allowed: true, dailyCap: cap }
    : decision;
  recordAutoFireDecision(auditDecision, { db: opts.db, now });
  return decision;
}
