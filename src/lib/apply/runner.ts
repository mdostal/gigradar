import { hasPortunusCredentials, portunusProblem } from "../config/portunus.js";
import { needsExperience } from "../matching/role-tier.js";
import { experienceLookup } from "../career-graph/duty-experience.js";
import { parseHTML } from "linkedom";
import { fetchSourceListings } from "../sources/browser-snapshot.js";
import { getResumeOverride, listResumeOverrides } from "../store/resume-overrides.js";
import { chooseResume } from "./resume-choice.js";
import { listAvoidedDraftPhrases } from "../store/draft-learning.js";
import { listConfirmedDraftAnswers } from "../content/answer-sources.js";
import { enqueueGigForApply } from "./apply-loop.js";
import { findDuplicateApplication, sameCompanyRole } from "./dedupe.js";
import { fillAfterScan } from "./queue-fill.js";
import { getDb, withTransaction } from "../store/db.js";
import { ensureMatchingRules } from "../store/matching-rules.js";
import { finishInboxLead, isInboxLeadPending, listInboxLeads } from "../store/inbox-followups.js";
import { isMailboxSource, sweepMailbox } from "../inbox/mailboxes.js";
import type { Config, DraftContent, Gig, MatchResult, RankBucketAssignment, SourceConfig } from "../types.js";
import { resolveLlmCredential, type LlmCredential } from "../config/env-store.js";
import { getSource, PartialSourceFetchError, type Source } from "../sources/source.js";
import { isVerificationChallengeContent, VerificationChallengeError } from "../sources/verification-challenge.js";
import { customLlmSource } from "../sources/custom-llm-source.js";
import { gmailDigestSource } from "../sources/gmail-digest-source.js";
import { workdaySourceFor } from "../sources/workday-source.js";
import { registerAllSources } from "../sources/register-all.js";
import { COMP_ANOMALY_LLM_CAP, detectCompAnomaly, reconcileCompAnomaly } from "../matching/comp-anomaly.js";
import { applyAiVerification } from "../matching/ai-verify.js";
import { assignRankBucket } from "../matching/rank-bucket.js";
import { applyRankBucketAiOverlay, ruleOnlyRankBucketAssignment } from "../matching/rank-bucket-ai-overlay.js";
import { assignPriorityLevel } from "../matching/priority-level.js";
import { addToMatch, getCompAnomaly, getPostingDetails, gigKey, isOutsideMatch, listApplyQueue, listGigs, listGroupScores, listStoredReadings, recordScan, recordSosiaComparison, resolveGigKey, saveDraft, stampDraftSosia, withStoredPostingDetails } from "../store/index.js";
import type { DbOption, RecordScanOptions, SourceRunErrorClass, SourceRunInput, SourceRunOutcome, SourceScanBatch } from "../store/index.js";
import { recordSourceRun } from "../store/source-runs.js";
import { listCareerNodes } from "../store/career-graph.js";
import { SessionAuthError } from "../auth/browser-session.js";
import { loadConfig } from "../config/load.js";
import { activeOtherProfiles } from "../profiles/registry.js";
import { isDefaultProfileActive, pinProfile, runInProfile } from "../store/profile-context.js";
import { assertDraftPayEligible, draftPayTerms } from "./pay.js";
import { researchPromptBlock } from "../research/public-info.js";
import { generateDraft, resolveApplicationFormat } from "./draft.js";
import { compareWithSosia, draftRequirements, sosiaCommandClient, sosiaNote, type SosiaClient } from "../sosia/compare.js";
import { draftCareerFacts, type DraftFactsOptions } from "../sosia/switch.js";
import { assessGig, scorePopulationsFor } from "./assess.js";

/**
 * scan-pipeline-per-source-timeout story (usability-and-completeness-audit
 * epic, triage t-001, p0/critical): the per-source budget every
 * `src.fetch()` call in the loop below is raced against. Live-confirmed
 * root cause (see this story's progress_note): NONE of the plain-`fetch()`
 * sources (`builtin`, `linkedin`, `fractionus`, `fractionaljobs`,
 * `fractionalfinders`, `braintrust`) pass an `AbortSignal` to `fetch()` —
 * a controlled local reproduction (a TCP server that accepts the
 * connection and never responds) proved a bare Node `fetch()` with no
 * signal simply never settles, matching the real 60+ minute production
 * hangs exactly (no child Chrome process was ever spawned during either
 * hang, ruling out the browser-automation sources).
 *
 * 60s: long enough that a genuinely slow browser-automation source
 * (wellfound/gofractional/ateam — real page loads, login flows, bot-
 * detection waits) isn't false-positive-killed on an ordinary slow cycle,
 * short enough that one hung source costs at most 60s of one scan cycle
 * instead of blocking every source after it forever. Deliberately a
 * `Promise.race` at THIS call site (not threaded into every adapter's own
 * `fetch()` via `AbortSignal`) per this story's own design_decisions: one
 * shared boundary fix across all 10 registered sources, zero changes to
 * any individual adapter.
 */
const SOURCE_FETCH_TIMEOUT_MS = 60_000;

/**
 * rank-bucket-ai-overlay-timeout-and-cap story (triage t-002, p1/major):
 * even with RANK_BUCKET_AI_OVERLAY_TIMEOUT_MS bounding each individual
 * `applyRankBucketAiOverlay()` call (rank-bucket-ai-overlay.ts), the
 * per-gig loop below calls it once per (gig, rankBuckets-configured,
 * opted-in group) pair for EVERY gig a source returns this cycle -- live
 * process inspection found this is what actually ran a real cycle 12+
 * minutes past its cron tick (a fresh `claude` CLI subprocess roughly
 * every 10-15s, one after another, with no cap at all). A per-call
 * timeout alone still lets the AGGREGATE cost scale unboundedly with
 * however many green/yellow gigs a cycle happens to see.
 *
 * Mirrors this codebase's existing `AUTO_DRAFT_CAP` precedent
 * (scheduler/index.ts) -- a fixed, non-configurable, exported per-cycle
 * ceiling on how many real LLM calls one stage of the pipeline can make,
 * with the SAME "gigs beyond the cap just don't get this stage this
 * cycle, and self-heal on a later scan once still green/yellow" posture
 * (see `runAutoDraft()`'s own doc comment in scheduler/index.ts).
 *
 * 10, not AUTO_DRAFT_CAP's 5: this cap only ever counts a call that would
 * ACTUALLY invoke the AI (`group.rankBucketAiOverlay === true` AND a
 * credential resolved this cycle -- see the call site below), and each
 * call is a single small structured-output classification, cheaper than
 * `stageApplication()`'s full draft-generation LLM call that
 * AUTO_DRAFT_CAP bounds. Worst case (every one of the 10 calls actually
 * hits RANK_BUCKET_AI_OVERLAY_TIMEOUT_MS's 20s deadline rather than
 * completing normally): 10 * 20s = 200s (~3.3min) added to a cycle --
 * still a small, BOUNDED addition instead of the unbounded tens-of-
 * minutes this story exists to fix. Normal case, going by this story's
 * own live-observed ~10-15s per real call: roughly 100-150s added, well
 * under the deliberately-shorter-than-a-typical-cron-tick budget this
 * fix targets.
 */
export const RANK_BUCKET_AI_OVERLAY_CAP = 10;

/**
 * ai-verify-timeout-and-cap story (triage t-003, p1/major): the IDENTICAL
 * unbounded-aggregate-cost risk `RANK_BUCKET_AI_OVERLAY_CAP` above exists
 * to bound, for `matching/ai-verify.ts`'s `applyAiVerification()` call
 * below -- a real claude-CLI/LLM call made per (gig, aiVerify-opted-in
 * group) pair, from the SAME per-gig loop, with `AI_VERIFY_TIMEOUT_MS`
 * (ai-verify.ts) bounding each individual call but not the aggregate.
 * Flagged by the developer who fixed t-002 and confirmed live/active:
 * BOTH of the owner's real groups (`fractional-hourly`, `full-time`) have
 * `aiVerify: true` today.
 *
 * Same value as `RANK_BUCKET_AI_OVERLAY_CAP` (10), for the same reasons:
 * this cap only ever counts a call that would ACTUALLY invoke the AI
 * (`group.aiVerify === true` AND a credential resolved this cycle -- the
 * same condition `applyAiVerification()` itself checks before calling
 * out), each call is a single small structured-output classification (the
 * same shape of call `RANK_BUCKET_AI_OVERLAY_CAP`'s own calls are, per
 * `AI_VERIFY_TIMEOUT_MS`'s own doc comment in ai-verify.ts), and the two
 * caps bound two independently-configured, potentially-simultaneously-hit
 * pipeline stages -- there's no shared reasoning for picking a different
 * number for one over the other absent a distinct observed cost profile,
 * which doesn't exist here (same call shape, same 20s per-call timeout).
 * Worst case (all 10 calls hit the 20s timeout): the same 200s (~3.3min)
 * addition `RANK_BUCKET_AI_OVERLAY_CAP`'s own doc comment above computes.
 *
 * The counter this cap bounds (`aiVerifyCallsThisCycle`, declared below)
 * is passed into `applyAiVerification()` as a remaining-budget number
 * rather than checked inline in this loop like `RANK_BUCKET_AI_OVERLAY_CAP`
 * is -- see `applyAiVerification()`'s own doc comment in ai-verify.ts for
 * why (that function's per-gig call internally loops over every matched,
 * opted-in group itself, unlike the rank-bucket overlay's per-(gig,group)
 * call site directly in this loop).
 */
export const AI_VERIFY_CAP = 10;

const KEPT_MATCH_REASON = "— match kept — it was made outside a scan, and there is no text to judge it by";

/** Thrown by {@link fetchWithTimeout} when `SOURCE_FETCH_TIMEOUT_MS` elapses before `src.fetch()` settles — distinguishable from a real thrown error (never confused with e.g. a bad-login `Error` in the catch block below) by its own `name` and a message that always contains "timed out after". */
export class SourceFetchTimeoutError extends Error {
  constructor(sourceId: string, timeoutMs: number) {
    super(`source "${sourceId}" timed out after ${timeoutMs}ms`);
    this.name = "SourceFetchTimeoutError";
  }
}

/**
 * Races `src.fetch()` against a deadline so a source whose promise never
 * settles (never resolves, never rejects) can't block the sequential loop
 * in `runRadar()` forever. The timeout's own `setTimeout` handle is always
 * cleared in `finally` — including on the timeout-wins branch, where the
 * still-pending `src.fetch()` promise is simply abandoned (never awaited
 * again) rather than cancelled; nothing here assumes adapters support
 * cancellation. Exported for this story's own regression test.
 */
export async function fetchWithTimeout(
  src: Pick<Source, "id" | "fetch">,
  cfg: SourceConfig,
  profile: Config["profile"],
  credential: LlmCredential | undefined,
  timeoutMs: number = SOURCE_FETCH_TIMEOUT_MS,
): Promise<Gig[]> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SourceFetchTimeoutError(src.id, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([src.fetch(cfg, profile, credential), deadline]);
  } finally {
    clearTimeout(timer!);
  }
}

interface SourceScanError {
  sourceId: string;
  message: string;
  needsVerification?: boolean;
  blockedUrl?: string;
  outcome?: "needs-sign-in";
  pageUrls?: readonly string[];
  importCall?: string;
}

/** "HTTP 403" / "answered HTTP 429" / "answered 403" in a source's own error message. */
const HTTP_STATUS_IN_MESSAGE = /(?:\bHTTP\s+|\banswered\s+(?:HTTP\s+)?)([1-5]\d\d)\b/;

/**
 * The source_runs outcome and core error class for an error a source's
 * fetch threw (#505). A verification page or a headless 403/429 is
 * `headless-blocked`, never `failed`: a headless result says nothing about
 * the owner's signed-in board. Reads the error's type and status code
 * only; the message itself is never stored.
 */
export function classifySourceError(e: unknown): { outcome: SourceRunOutcome; errorClass: SourceRunErrorClass } {
  if (e instanceof VerificationChallengeError) return { outcome: "headless-blocked", errorClass: "verification-challenge" };
  if (e instanceof SessionAuthError || (typeof e === "object" && e !== null && (e as { outcome?: unknown }).outcome === "needs-sign-in")) {
    return { outcome: "needs-sign-in", errorClass: "sign-in" };
  }
  if (e instanceof PartialSourceFetchError) return { outcome: "partial", errorClass: "partial-fetch" };
  if (e instanceof SourceFetchTimeoutError) return { outcome: "failed", errorClass: "timeout" };
  const status = typeof e === "object" && e !== null && typeof (e as { status?: unknown }).status === "number"
    ? (e as { status: number }).status
    : Number(HTTP_STATUS_IN_MESSAGE.exec(e instanceof Error ? e.message : String(e))?.[1] ?? NaN);
  if (status === 403) return { outcome: "headless-blocked", errorClass: "http-403" };
  if (status === 429) return { outcome: "headless-blocked", errorClass: "http-429" };
  if (Number.isFinite(status)) return { outcome: "failed", errorClass: "http-error" };
  return { outcome: "failed", errorClass: "error" };
}

export async function importSourceSnapshot(
  config: Config,
  sourceId: string,
  input: { listings?: unknown; html?: string },
  storeOpts: RecordScanOptions = {},
  credential?: LlmCredential,
) {
  if ((input.listings === undefined) === (input.html === undefined)) {
    throw new Error("Give either listings or html.");
  }
  const source = config.sources.find((entry) => entry.id === sourceId);
  if (!source) throw new Error(`No configured source "${sourceId}".`);
  const extractor = source.kind === "workday" ? workdaySourceFor(source).pageExtractor : getSource(sourceId)?.pageExtractor;
  if (!extractor) throw new Error(`Source "${sourceId}" has no page extractor.`);

  let listings = input.listings;
  if (input.html !== undefined) {
    const { document } = parseHTML(input.html);
    if (isVerificationChallengeContent(`${document.title}\n${document.body.textContent?.slice(0, 2000) ?? ""}`)) {
      throw new Error("The saved page contains a verification challenge. Save a page showing the actual listings.");
    }
    listings = extractor.parse(input.html);
  }
  const snapshot = extractor.normalize(listings);
  if (input.html !== undefined && snapshot.length === 0) {
    throw new Error(`No listings found in the saved page for "${sourceId}".`);
  }
  const { results, passed, newlyInsertedKeys } = await runRadar(
    { ...config, sources: [{ ...source, enabled: true }] },
    storeOpts,
    { snapshot, inboxSources: [], credential, fullConfig: config },
  );
  return { found: results.length, passed: passed.length, newlyInsertedKeys };
}

/**
 * One radar run: for every enabled source, fetch -> gate -> tier -> collect,
 * then persist the scan (and run delisting detection) via the store's
 * recordScan(). Returns every result (passers AND rejections-with-reasons)
 * so nothing is silently dropped. This is the primitive a cron or the /api
 * route calls.
 *
 * tier() runs after gate() for every gig, independent of pass/fail — a
 * rejected gig still gets a GREEN/YELLOW/RED role-area classification, since
 * tiering answers a different question ("is this my kind of role?") than the
 * gate's hard constraints. A group's roleArea is optional; when unset,
 * EMPTY_ROLE_AREA_CONFIG makes every gig tier YELLOW for that group rather
 * than erroring. The tier is stamped onto the persisted Gig (gig.tier) so it
 * survives the trip through the store — see Gig.tier's doc in ../types.ts.
 *
 * multi-group-architecture epic: every gig also gets evaluated against
 * EVERY one of the owner's configured Config.groups that this source is in
 * scope for (SourceConfig.groupIds, default: every group) — see
 * matching/group-match.ts's matchGroups(). Gig.matchedGroupIds/
 * matchedGroupTiers carry that full per-group picture; the flat
 * Gig.tier/matchedProfileIds fields (and this function's own MatchResult.
 * pass/reasons/score) stay anchored to the FIRST in-scope group for
 * backward compatibility — byte-identical to pre-multi-group behavior for
 * a not-yet-multi-group install, which has exactly one group.
 *
 * `storeOpts` forwards straight to recordScan() (db/now overrides) — tests
 * use it to point at a temp database instead of the process-wide default.
 *
 * `runOpts.credential` (llm-custom-sources epic; widened from a raw
 * `anthropicApiKey` string by llm-provider-harness's
 * custom-llm-source-credential-migration story): forwarded as `fetch()`'s
 * optional 3rd argument to EVERY source uniformly — every hand-written
 * adapter ignores it (see source.ts's `fetch()` doc comment); only
 * `kind: "custom-llm"`/`kind: "gmail-digest"` sources (routed to
 * `customLlmSource`/`gmailDigestSource` below) read it. Resolved by the
 * CALLER (CLI `main()`/the scheduler/agent-chat-loop.ts's run_scan tool),
 * never module-scope — same discipline `stageApplication()`'s own
 * `credential` parameter already established.
 */
export function runRadar(...args: Parameters<typeof runRadarPinned>): ReturnType<typeof runRadarPinned> {
  return pinProfile(() => runRadarPinned(...args));
}

async function runRadarPinned(
  config: Config,
  storeOpts: RecordScanOptions = {},
  /**
   * `fullConfig`: give it when `config` holds only some of the configured sources. The matching rules judge stored gigs of every source.
   * `fanOut`: with `fullConfig`, still scan the other search profiles (#660). A full scan always does.
   */
  runOpts: { credential?: LlmCredential; inboxSources?: readonly SourceConfig[]; snapshot?: Gig[]; fullConfig?: Config; prefetched?: SharedFetches; fanOut?: boolean } = {},
): Promise<{
  results: MatchResult[];
  passed: MatchResult[];
  /**
   * `needsVerification`/`blockedUrl` (verification-copilot epic): set ONLY
   * when the caught error was a `VerificationChallengeError` — checked
   * HERE, where the real thrown error object is still available, before
   * it's flattened to a plain message string below. A caller (the
   * scheduler's raiseIssue() loop) reads these to route this failure to a
   * distinctly-titled issue instead of the generic "Source fetch failed."
   */
  errors: SourceScanError[];
  /**
   * Store keys (gigKey(sourceId, externalId)) that were BRAND NEW this run
   * — recordScan()'s own `upserted[].inserted` signal, surfaced here so a
   * caller (the scheduler's notify-on-green-match story) can tell "just
   * discovered this cycle" apart from "already existed, re-seen." Empty
   * when every enabled source errored (recordScan() never ran).
   */
  newlyInsertedKeys: string[];
  /**
   * The `source_runs` rows this call wrote, one per enabled source (#505).
   * A caller that records a scan cycle links them to it with
   * `linkSourceRunsToCycle()`.
   */
  sourceRunIds?: number[];
  /**
   * Search profiles (#660): one entry per other active profile this full
   * scan also ran for, with that profile's own outcome. Absent when the
   * install has one profile, or the call was not a full scan of the
   * default profile.
   */
  profileRuns?: ProfileRunSummary[];
}> {
  ensureMatchingRules(runOpts.fullConfig ?? config, { db: storeOpts.db, now: storeOpts.now });
  const results: MatchResult[] = [];
  const errors: SourceScanError[] = [];
  const batches: SourceScanBatch[] = [];
  // One source_runs row per enabled source, written once recordScan() has said which gigs were new.
  const sourceRuns: (SourceRunInput & { keys?: Set<string> })[] = [];
  // rank-bucket-ai-overlay-timeout-and-cap story: counts only calls that
  // actually invoke the AI (see the call site below) — local to one
  // runRadar() invocation (one scan cycle), never module-scope state, so
  // concurrent/sequential test runs and separate cycles never leak into
  // each other.
  let rankBucketAiOverlayCallsThisCycle = 0;
  // ai-verify-timeout-and-cap story: same "local to one runRadar()
  // invocation, never module-scope state" discipline as
  // rankBucketAiOverlayCallsThisCycle above, for the SAME reasons.
  let aiVerifyCallsThisCycle = 0;

  // Listings fetched this run from sources other profiles may reuse (sharedFetchKey()).
  const capturedFetches: SharedFetches = new Map();

  let compCalls = 0;
  async function evaluateBatch(sc: SourceConfig, gigs: Gig[]) {
    const matches: MatchResult[] = [];
    // multi-group-architecture epic: which of the owner's configured
    // groups this source's gigs get evaluated against. Absent
    // SourceConfig.groupIds means every group — a source is shared across
    // every search unless deliberately scoped down. Resolved once per
    // source (not per gig) since it never varies within one source's batch.
    const scopedGroupIds = sc.groupIds ?? config.groups.map((grp) => grp.id);
    const scopedGroups = config.groups.filter((grp) => scopedGroupIds.includes(grp.id));
    // ai-match-verification epic: lookup for applyAiVerification() below,
    // built once per source (not per gig) since scopedGroups never varies
    // within one source's batch.
    const scopedGroupsById = new Map(scopedGroups.map((grp) => [grp.id, grp]));
    // The first in-scope group anchors this gig's BACKWARD-COMPATIBLE flat
    // tier/matchedProfileIds/reasons/score (Gig.tier, Gig.matchedProfileIds)
    // — for a not-yet-multi-group install (exactly one group, every source
    // scoped to it) this is byte-identical to pre-multi-group behavior. A
    // real multi-group install's per-group detail lives in
    // matchedGroupIds/matchedGroupTiers instead (see below), never lost.
    const primaryGroup = scopedGroups[0];

    // customizable-tier-scoring epic: for every in-scope group using
    // "percentile" tier scoring, pre-fetch the population of OTHER
    // currently-tracked gigs' scores ONCE per source (not per gig) — see
    // matching/score-tiering.ts's own header comment for why this read
    // happens here (the one impure call site) rather than inside the pure
    // matchGroups()/computeTier() pipeline. A group not using percentile
    // mode never gets a DB query.
    const scorePopulations = scorePopulationsFor(scopedGroups, storeOpts);
    // adjacent-role-fit (PANT-4309): the owner's record, read once per source, for groups judged on duties.
    const experience = needsExperience(scopedGroups) ? experienceLookup(storeOpts) : undefined;

    // A feed card often has no description. What the store knows about those
    // gigs is read once per source, so they are not judged by their title alone.
    const withoutText = (g: Gig) => !g.description?.trim();
    const readings = listStoredReadings(gigs.filter((g) => !g.closed && withoutText(g)).map((g) => gigKey(g.sourceId, g.externalId)), storeOpts);

    // Dedup this source's own fetch by key (defends against a single fetch
    // call returning the same externalId twice) before gating and persisting.
    const seenInBatch = new Set<string>();
    const deduped: Gig[] = [];
    for (const input of gigs) {
      const g = { ...input };
      const key = gigKey(g.sourceId, g.externalId);
      if (seenInBatch.has(key)) continue;
      seenInBatch.add(key);
      // A posting its source shows as closed is never matched or drafted;
      // recordScan only uses it to mark the stored gig unavailable.
      if (g.closed) { deduped.push(g); continue; }
      const reading = withoutText(g) ? readings.get(key) : undefined;
      if (reading?.description?.trim()) g.description = reading.description;
      // Without text anywhere, a match made outside a scan is kept: this scan only adds to it.
      const outside = reading && withoutText(g) && isOutsideMatch(reading) ? reading : undefined;

      // Only the owner tool can confer manual status, never the incoming source.
      delete g.compAnomaly;
      const prior = getCompAnomaly(key, storeOpts);
      if (prior?.source === "manual") {
        g.compAnomaly = prior;
        g.rate = prior.correctedRate ?? prior.originalRate;
      } else {
        // Pay an agent read on the employer's page outlives a listing that posts none (#657).
        Object.assign(g, withStoredPostingDetails(g, getPostingDetails(key, storeOpts)));
        const triggers = detectCompAnomaly(g, config.apply?.payCheck);
        if (triggers.length) {
          const credential = compCalls < COMP_ANOMALY_LLM_CAP ? runOpts.credential : undefined;
          if (credential) compCalls++;
          await reconcileCompAnomaly(g, triggers, credential);
        }
      }

      // The synchronous gate, group match and flat tier (assess.ts); the
      // async AI steps stay here, around it.
      const assessed = assessGig(g, config, { groups: scopedGroups, scorePopulations, experience, deferPriority: true });
      const { gate: gateResult, matchedGroupIds: heuristicMatchedGroupIds, groupTiers, groupScores, groupBands, groupProfileIds } = assessed;
      // ai-match-verification epic: a second, LLM-driven check, spent only
      // on groups the heuristic ALREADY matched and that opted in via
      // GroupConfig.aiVerify — see matching/ai-verify.ts's header comment.
      // No-op (matchedGroupIds/aiFlags pass through unchanged) when no
      // group in scope has aiVerify on, or no LLM credential resolved this
      // cycle — byte-identical to before this feature existed either way.
      // ai-verify-timeout-and-cap story (triage t-003): the remaining
      // AI_VERIFY_CAP budget for this cycle is passed in so
      // applyAiVerification()'s own per-group loop stops calling out once
      // it's exhausted (see that function's own doc comment for why the
      // cap check lives there rather than here, unlike
      // RANK_BUCKET_AI_OVERLAY_CAP's below) — `callsMade` reports back how
      // many real calls it actually made, so this cycle's running counter
      // stays accurate across every gig/source this loop still has left.
      // A kept group is not asked about again: the AI would see only the title.
      const { matchedGroupIds, aiFlags: newAiFlags, callsMade: aiVerifyCallsMade } = await applyAiVerification(
        g,
        heuristicMatchedGroupIds.filter((id) => !outside?.matchedGroupIds?.includes(id)),
        scopedGroupsById,
        config.profile,
        config.applyProfile,
        runOpts.credential,
        Math.max(0, AI_VERIFY_CAP - aiVerifyCallsThisCycle),
      );
      aiVerifyCallsThisCycle += aiVerifyCallsMade ?? 0;
      const aiFlags = { ...outside?.aiFlags, ...newAiFlags };
      const kept = outside && addToMatch({ ...outside, aiFlags }, assessed, matchedGroupIds, primaryGroup?.id ?? "");
      // The flat/legacy Gig.tier stays anchored to the primary group's OWN
      // tier result (customizable-tier-scoring epic: respects that group's
      // own tierScoring mode now, not always the keyword classifier) —
      // EMPTY_ROLE_AREA_CONFIG's "yellow" default when there's no primary
      // group at all. assessGig() computed it above.
      const primaryTierResult = { tier: assessed.tier, reasons: assessed.tierReasons };
      // ai-verify-tier-integration story (config-rebuild-and-match-quality
      // epic): applyAiVerification()'s verdict used to be computed and
      // persisted (aiFlags, ai_flags DB column) but never actually
      // affected flatTier or reached the UI anywhere — confirmed live
      // this session ("This is supposed to have multiple levels and an AI
      // assistant on top to help sort and it seems that is not happening
      // at all," owner's own words). Real fix, scoped to match
      // ai-verify.ts's own stated philosophy ("never a replacement for
      // [the heuristic]"): a GREEN match the AI explicitly rejected
      // (confirmed: false) downgrades to YELLOW — still visible, still
      // reviewable, never silently hidden or hard-rejected — with the
      // model's own reason appended to flatReasons so it shows up
      // wherever reasons already render. yellow/red are left untouched
      // (nothing to downgrade to; the badge/tooltip in dashboard-client.tsx
      // still surfaces the AI's reason regardless of tier).
      const primaryAiFlag = primaryGroup ? aiFlags[primaryGroup.id] : undefined;
      const aiDowngraded = primaryAiFlag?.confirmed === false && primaryTierResult.tier === "green";
      const flatTier = aiDowngraded ? "yellow" : primaryTierResult.tier;
      const flatReasons = aiDowngraded
        ? [...primaryTierResult.reasons, `⚠ AI verification: ${primaryAiFlag!.reason} (downgraded green → yellow)`]
        : primaryTierResult.reasons;
      const flatScore = assessed.score;
      // rate-band-match-quality epic: same primary-group-anchoring
      // convention as flatTier/flatScore above -- "out-of-band" (not
      // undefined) when there's no primary group at all, since nothing
      // configured means nothing can be in-band, mirroring gateResult's
      // own fail-closed default in that same no-primary-group case above.
      const flatMatchBand = assessed.band;
      // rank-buckets epic: only groups that actually have rankBuckets
      // configured get an entry -- same sparse-entry convention aiFlags
      // already uses (a group with nothing to check has no entry at all,
      // never a fabricated "unassigned" placeholder). Runs the rule-based
      // evaluator (rank-bucket.ts) then the opt-in AI overlay
      // (rank-bucket-ai-overlay.ts) for each, per group.
      const matchedRankBuckets: Record<string, RankBucketAssignment> = {};
      for (const group of scopedGroups) {
        if (!group.rankBuckets || group.rankBuckets.length === 0) continue;
        const ruleResult = assignRankBucket(g, group.rankBuckets);
        // rank-bucket-ai-overlay-timeout-and-cap story (triage t-002):
        // this call would actually spawn a real claude-CLI subprocess only
        // when the group opted in AND a credential resolved this cycle —
        // the SAME condition applyRankBucketAiOverlay() itself checks
        // before calling out (rank-bucket-ai-overlay.ts). Only THAT case
        // counts against RANK_BUCKET_AI_OVERLAY_CAP; a call that would be
        // a free no-op anyway never spends cap budget for nothing.
        const wouldCallAi = group.rankBucketAiOverlay === true && runOpts.credential !== undefined;
        if (wouldCallAi && rankBucketAiOverlayCallsThisCycle >= RANK_BUCKET_AI_OVERLAY_CAP) {
          // Over the per-cycle cap: keep the rule-based result for THIS
          // cycle rather than spawning another subprocess — no data loss,
          // this gig is picked up by the AI overlay on a later scan once
          // it's still green/yellow and re-scanned (same self-heals
          // pattern this codebase already uses elsewhere — see
          // RANK_BUCKET_AI_OVERLAY_CAP's own doc comment above).
          matchedRankBuckets[group.id] = ruleOnlyRankBucketAssignment(ruleResult);
          continue;
        }
        if (wouldCallAi) rankBucketAiOverlayCallsThisCycle += 1;
        matchedRankBuckets[group.id] = await applyRankBucketAiOverlay(g, group, ruleResult, runOpts.credential);
      }
      // Same primary-group-anchoring convention as flatTier/flatMatchBand
      // above -- undefined (not a fabricated default) when the primary
      // group has no rankBuckets configured at all.
      const flatRankBucket = primaryGroup ? matchedRankBuckets[primaryGroup.id] : undefined;
      // Stamp tier + matchedProfileIds/matchedGroupIds/matchedGroupTiers
      // onto the persisted gig (not the original `g`, so a caller's own
      // Gig object is never mutated) — this is the object that both the
      // batch and the returned MatchResult reference, so the store and the
      // in-memory result agree on all of it.
      const gigWithTier: Gig = {
        ...g,
        tier: flatTier,
        matchedProfileIds: gateResult.matchedProfiles,
        matchedGroupIds,
        matchedGroupTiers: groupTiers,
        matchScore: flatScore,
        matchedGroupScores: groupScores,
        matchBand: flatMatchBand,
        matchedGroupBands: groupBands,
        matchedGroupProfileIds: groupProfileIds,
        assessment: assessed.assessment,
        ...(kept && { ...kept, assessment: outside.assessment }),
        ...(Object.keys(aiFlags).length > 0 ? { aiFlags } : {}),
        ...(Object.keys(matchedRankBuckets).length > 0 ? { matchedRankBuckets } : {}),
        ...(flatRankBucket ? { rankBucket: flatRankBucket } : {}),
      };

      gigWithTier.priorityAssignment = assignPriorityLevel(gigWithTier, config);
      deduped.push(gigWithTier);
      matches.push({
        ...gateResult,
        // "pass" reflects whether this gig cleared ANY in-scope group, not
        // just the primary one — the auto-draft/notify-on-green-match
        // consumers of RunRadar()'s own `passed` list must react to a real
        // match in ANY of the owner's groups, not just whichever happens
        // to be first. Byte-identical to before for a single-group install
        // (there IS only one group to check).
        pass: (kept?.matchedGroupIds ?? matchedGroupIds).length > 0,
        gig: gigWithTier,
        tier: gigWithTier.tier,
        matchBand: gigWithTier.matchBand,
        ...(kept?.matchedProfileIds && { matchedProfiles: kept.matchedProfileIds }),
        reasons: [...gateResult.reasons, ...(kept ? [KEPT_MATCH_REASON] : flatReasons)],
      });
    }
    return { gigs: deduped, matches };
  }

  // An IMAP mailbox (#294) is mail only: it has no gigs to fetch. The inbox sweep below reads it.
  for (const sc of config.sources.filter((s) => s.enabled && s.kind !== "imap-mailbox")) {
    const problem = portunusProblem(sc);
    if (problem) {
      errors.push({ sourceId: sc.id, message: problem });
      sourceRuns.push({ sourceId: sc.id, outcome: "failed", errorClass: "error" });
      continue;
    }
    // llm-custom-sources epic: a kind:"custom-llm" source is NEVER in the
    // static registerSource() registry (its id is whatever the owner typed
    // in, e.g. "monster") — see design-discussion.md §3 for why this ONE
    // fallback line (not dynamic registerSource() calls, not codegen) is
    // the chosen mechanism, and custom-llm-source.ts's own header comment.
    // email-digest-ingestion epic extends the SAME fallback chain a
    // second time for kind:"gmail-digest" — not a second, parallel
    // mechanism.
    // PANT-1963: a config whose kind names its own adapter keeps it even
    // when a built-in source later takes the same id (an "indeed" config
    // added from the Indeed preset predates the built-in "indeed" source).
    const builtin = sc.kind === "custom-llm" || sc.kind === "gmail-digest" || sc.kind === "workday" ? undefined : getSource(sc.id);
    let workday: ReturnType<typeof workdaySourceFor> | undefined;
    if (sc.kind === "workday") {
      try {
        workday = workdaySourceFor(sc);
      } catch (e) {
        errors.push({ sourceId: sc.id, message: e instanceof Error ? e.message : String(e) });
        sourceRuns.push({ sourceId: sc.id, ...classifySourceError(e) });
        continue;
      }
    }
    const src: Pick<Source, "id" | "fetch" | "fetchWithCoverage" | "incremental" | "pageExtractor" | "browserPreferred"> | undefined = builtin ?? workday ?? (
      sc.kind === "custom-llm" ? customLlmSource :
      sc.kind === "gmail-digest" ? {
        id: gmailDigestSource.id,
        incremental: gmailDigestSource.incremental,
        fetch: (sourceConfig: SourceConfig, profile: Config["profile"], credential?: LlmCredential) =>
          gmailDigestSource.fetch(sourceConfig, profile, credential, {
            ...storeOpts,
            digestMailbox: (runOpts.inboxSources ?? config.sources).find((mailbox) =>
              mailbox.enabled && mailbox.kind === "imap-mailbox" && mailbox.id === sourceConfig.settings?.digestMailboxId),
          }),
      } : undefined
    );
    if (!src) {
      errors.push({ sourceId: sc.id, message: "no such registered source" });
      sourceRuns.push({ sourceId: sc.id, outcome: "failed", errorClass: "unregistered-source" });
      continue;
    }
    let gigs: Gig[] = [];
    let isPartial = false;
    // NULL unless the source says whether it read every page (Source.fetchWithCoverage).
    let complete: boolean | null = null;
    const fetchWithCoverage = src.fetchWithCoverage?.bind(src);
    const fetchListings: Source["fetch"] = fetchWithCoverage
      ? async (cfg, profile, credential) => {
        const read = await fetchWithCoverage(cfg, profile, credential);
        complete = read.complete;
        return read.gigs;
      }
      : src.fetch.bind(src);
    // Search profiles (#660): a public board's listings are the same for
    // everyone, so a scan fetches them once and every profile scores them.
    const shareKey = runOpts.snapshot ? undefined : sharedFetchKey(sc, builtin);
    const shared = shareKey ? runOpts.prefetched?.get(shareKey) : undefined;
    try {
      if (shared) {
        gigs = structuredClone(shared.gigs);
        complete = shared.complete;
      } else
      // scan-pipeline-per-source-timeout story: raced against a 60s
      // deadline (see fetchWithTimeout's own doc comment above) so a
      // source whose fetch() never settles can't block every source after
      // it in this loop forever — see this story's progress_note for the
      // live-confirmed hang this fixes.
      gigs = runOpts.snapshot ?? await fetchWithTimeout(
        { id: src.id, fetch: (cfg, profile, credential) => fetchSourceListings({ fetch: fetchListings, pageExtractor: src.pageExtractor, browserPreferred: src.browserPreferred }, cfg, profile, credential) },
        sc, config.profile, runOpts.credential,
      );
      if (shareKey && !shared && !runOpts.snapshot) capturedFetches.set(shareKey, { gigs: structuredClone(gigs), complete });
    } catch (e) {
      if (hasPortunusCredentials(sc)) {
        errors.push({ sourceId: sc.id, message: "Fetch failed for a Portunus-backed source. Check Settings → Plugins." });
        sourceRuns.push({ sourceId: sc.id, ...classifySourceError(e) });
        continue;
      }
      if (e instanceof PartialSourceFetchError) {
        // A paginated source failed on a later page after earlier pages
        // succeeded: keep the gigs already read (as a non-full scan so
        // unseen gigs from later pages are never marked delisted) and
        // still report the source as incomplete in errors[].
        gigs = e.gigs;
        isPartial = true;
        complete = false;
        errors.push({ sourceId: sc.id, message: e.message });
      } else {
        // A source that needs login throws — report it, don't fake zero results.
        // Crucially: do NOT push a batch for it either, so recordScan can tell
        // "errored" apart from "ran, found zero" (see store/gigs.ts recordScan doc).
        // A SourceFetchTimeoutError lands here too (thrown by the deadline
        // race, not by src.fetch() itself) and is handled identically to a
        // real thrown error — same errors[] entry shape, same "continue to
        // the next source" behavior, same downstream backoff.ts treatment —
        // just with its own distinguishable "timed out after Nms" message.
        if (e instanceof VerificationChallengeError) {
          const pageUrls = src.pageExtractor?.pageUrls;
          const importCall = pageUrls ? `import_source_snapshot({ sourceId: ${JSON.stringify(sc.id)}, listings })` : undefined;
          const message = pageUrls
            ? `The scan hit a verification page. Your signed-in browser is likely fine. Open ${pageUrls.join(", ")} in that browser. Get the extractor with npm run sources:import -- --source ${sc.id} --print-extractor, then pass the listings to ${importCall}.`
            : e.message;
          errors.push({ sourceId: sc.id, message, needsVerification: true, blockedUrl: e.url,
            ...(pageUrls && { outcome: "needs-sign-in", pageUrls, importCall }),
          });
        } else {
          errors.push({ sourceId: sc.id, message: e instanceof Error ? e.message : String(e) });
        }
        sourceRuns.push({ sourceId: sc.id, ...classifySourceError(e) });
        continue;
      }
    }

    const evaluated = await evaluateBatch(sc, gigs);
    results.push(...evaluated.matches);
    // Mail digests are incremental and cannot tell us that a posting disappeared.
    // Partial fetches also cannot tell us that postings on unread pages disappeared.
    batches.push({ sourceId: sc.id, gigs: evaluated.gigs, isFullScan: runOpts.snapshot === undefined && !src.incremental && !isPartial });
    sourceRuns.push({
      sourceId: sc.id,
      outcome: isPartial ? "partial" : "ok",
      ...(isPartial && { errorClass: "partial-fetch" as const }),
      fetched: gigs.length,
      passed: evaluated.matches.filter((m) => m.pass).length,
      complete,
      keys: new Set(evaluated.gigs.map((g) => gigKey(g.sourceId, g.externalId))),
    });
  }

  // Persist the scan + run delisting detection. Skipped when every enabled
  // source errored (nothing to record, no DB connection needs opening).
  const newlyInsertedKeys =
    batches.length > 0 ? recordScan(batches, { closeApplications: config.applicationDue?.closeWhenPostingCloses ?? false, ...storeOpts }).upserted.filter((u) => u.inserted).map((u) => u.key) : [];

  // A failed insert never fails the scan; it is logged with a core string only.
  const sourceRunIds: number[] = [];
  const ranAt = storeOpts.now ?? new Date().toISOString();
  for (const { keys, ...run } of sourceRuns) {
    try {
      sourceRunIds.push(recordSourceRun({
        ...run,
        ranAt,
        ...(keys && { new: newlyInsertedKeys.filter((key) => keys.has(key)).length }),
      }, storeOpts));
    } catch {
      console.error(`gigradar: could not record the source_runs row for "${run.sourceId}".`);
    }
  }

  const sweptMailboxes = new Set<string>();
  // Every connected mailbox (#294), Gmail or IMAP; each read lands in mailbox_runs as that mailbox's health.
  const inboxSources = (runOpts.inboxSources ?? config.sources).filter((s) => s.enabled && isMailboxSource(s));
  for (const source of inboxSources) {
    const swept = await sweepMailbox(source, sweptMailboxes, { db: storeOpts.db });
    if (swept.outcome === "ok") continue;
    const message = swept.error ?? "the mailbox could not be read";
    const label = source.kind === "imap-mailbox" ? "Mail follow-ups" : "Gmail follow-ups";
    const previous = errors.find((entry) => entry.sourceId === source.id);
    if (!previous) errors.push({ sourceId: source.id, message: `${label}: ${message}` });
    else if (previous.message !== message) previous.message += ` ${label}: ${message}`;
  }

  if (inboxSources.length > 0) {
    const db = storeOpts.db ?? getDb();
    const opts = { ...storeOpts, db };
    const sources = new Map(inboxSources.map((source) => [source.id, source]));
    for (const lead of listInboxLeads(opts, true).reverse()) {
      const source = sources.get(lead.gig.sourceId);
      if (!source) continue;
      const { matches } = await evaluateBatch(source, [lead.gig]);
      const match = matches[0]!;
      const key = gigKey(match.gig.sourceId, match.gig.externalId);
      const queued = withTransaction(db, () => {
        if (!isInboxLeadPending(lead, opts)) return false;
        if (!match.pass || match.tier === "red") {
          finishInboxLead(lead, "filtered", opts);
          return false;
        }
        const identity = { gigKey: key, company: match.gig.company, role: match.gig.title };
        const existing = listGigs({}, opts).some((gig) =>
          gig.url === match.gig.url ||
          (gig.status === "new" && sameCompanyRole(identity, { company: gig.company, role: gig.title })));
        const alreadyQueued = listApplyQueue({ state: "queued" }, opts).some((item) => sameCompanyRole(identity, item));
        if (existing || alreadyQueued || findDuplicateApplication(identity, opts)) {
          finishInboxLead(lead, "duplicate", opts);
          return false;
        }
        const stored = recordScan([{ sourceId: source.id, gigs: [match.gig], isFullScan: false }], opts).upserted[0]!;
        if (!stored.inserted) {
          finishInboxLead(lead, "duplicate", opts);
          return false;
        }
        if (!finishInboxLead(lead, "queued", opts)) return false;
        enqueueGigForApply(stored.key, { ...opts, config, allowDeferredOnCap: true });
        return true;
      });
      if (queued) {
        results.push(match);
        newlyInsertedKeys.push(key);
      }
    }
  }
  if (batches.length > 0) fillAfterScan(runOpts.fullConfig ?? config, storeOpts);
  // Every gig and email lead carries the resume chosen for its role, and why.
  if (results.length > 0) {
    const overrides = listResumeOverrides(storeOpts);
    for (const { gig } of results) {
      gig.resumeChoice = chooseResume(gig, config.applyProfile, overrides.get(gigKey(gig.sourceId, gig.externalId)));
    }
  }
  const passed = results.filter((r) => r.pass).sort((a, b) => b.score - a.score);
  // A scan of only some sources (fullConfig given: a single-source retry) leaves the other profiles alone,
  // unless the caller asks for them: the scheduler's cycle does.
  const fanOut =
    !storeOpts.db && !runOpts.snapshot && !runOpts.prefetched && (!runOpts.fullConfig || runOpts.fanOut === true) && isDefaultProfileActive();
  const profileRuns = fanOut ? await runOtherProfiles(capturedFetches, runOpts.credential) : [];
  return { results, passed, errors, newlyInsertedKeys, sourceRunIds, ...(profileRuns.length > 0 && { profileRuns }) };
}

/** One source's listings as fetched once in a scan, keyed by sharedFetchKey(). */
export type SharedFetches = Map<string, { gigs: Gig[]; complete: boolean | null }>;

export interface ProfileRunSummary {
  profileId: string;
  label: string;
  ok: boolean;
  passed: number;
  newCount: number;
  errors: SourceScanError[];
}

/** Kinds whose listings depend on who is signed in or which mailbox is read: never shared. */
const UNSHARED_KINDS = new Set(["custom-llm", "gmail-digest", "imap-mailbox", "workday"]);

/**
 * The key two profiles' identical source configs share a fetch under, or
 * undefined when the fetch must stay the profile's own: a source that
 * signs in, holds a key, or reads a mailbox fetches what that one person
 * can see.
 */
export function sharedFetchKey(sc: SourceConfig, source: Pick<Source, "auth"> | undefined): string | undefined {
  if (!source || source.auth !== "none" || (sc.kind && UNSHARED_KINDS.has(sc.kind))) return undefined;
  if (hasPortunusCredentials(sc) || Object.values(sc.settings ?? {}).some((v) => typeof v === "string" && /^(env|portunus):/.test(v))) return undefined;
  const { enabled: _enabled, groupIds: _groupIds, ...fetchShape } = sc;
  return JSON.stringify(Object.entries(fetchShape).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Runs the scan for every other active search profile (#660) in that
 * profile's own context: its config, .env, sessions and store. Public
 * listings the default profile's run already fetched are reused; anything
 * signed in is fetched with the profile's own session. One profile's
 * failure never stops another's.
 */
async function runOtherProfiles(fetched: SharedFetches, credential: LlmCredential | undefined): Promise<ProfileRunSummary[]> {
  const summaries: ProfileRunSummary[] = [];
  for (const profile of activeOtherProfiles()) {
    try {
      const run = await runInProfile(profile.id, () => runRadar(loadConfig(), {}, { credential, prefetched: fetched }));
      summaries.push({ profileId: profile.id, label: profile.label, ok: true, passed: run.passed.length, newCount: run.newlyInsertedKeys.length, errors: run.errors });
    } catch (e) {
      summaries.push({ profileId: profile.id, label: profile.label, ok: false, passed: 0, newCount: 0,
        errors: [{ sourceId: "profile", message: e instanceof Error ? e.message : String(e) }] });
    }
  }
  return summaries;
}

/**
 * ASSISTED apply — the "runs the apps with them" layer. This intentionally
 * does NOT blast auto-submissions. It stages a per-gig application draft
 * (a real, LLM-generated cover message + any structured answers, grounded
 * in the user's own `Profile`/`Config.applyProfile`) for review, mirroring
 * the human-in-the-loop model — the user always approves before anything is
 * submitted. `draft-generation-foundation` story, `assisted-apply-drafting`
 * epic.
 */
export interface ApplicationDraft {
  gig: Gig;
  content: DraftContent;
  status: "draft";
}

/** so-07: whether a requirement names a skill node of the career graph (requirements are named after their node). */
function careerSkillNames(storeOpts: DbOption): (requirement: string) => boolean {
  const skills = new Set(listCareerNodes({ kind: "skill" }, storeOpts).map((node) => node.name.toLowerCase()));
  return (requirement) => skills.has(requirement.toLowerCase());
}

/**
 * Stages a real application draft for `r.gig` and persists it (status
 * `"draft"`) via `saveDraft()`. Two guardrails fire BEFORE any LLM call is
 * made, in this order:
 *
 * 1. `r.tier === "red"` — a minimal, common-sense guardrail (never spend a
 *    real LLM call drafting for a gig the tiering system already flagged as
 *    clearly off-target). Green and yellow are both draftable; this is
 *    deliberately narrower than the full 4-check gate reserved for the
 *    later auto-fire epic (see design_decisions in this story's YAML).
 * 2. `config.applyProfile` unset — `generateDraft()` needs real contact/
 *    apply fields to draft anything meaningful; rather than attempt a
 *    degraded draft with garbled/missing fields, this throws a specific,
 *    actionable error pointing at `/config` (this project's established
 *    "throw loud, don't silently degrade" convention).
 *
 * `credential` is a REQUIRED parameter, resolved by the CALLER (matching
 * `generateDraft()`'s own real shape — see draft.ts's header comment) —
 * this function never reads `process.env` or holds a module-scope client
 * itself; it only ever forwards `credential` straight through to
 * `generateDraft()`.
 */
export function stageApplication(...args: Parameters<typeof stageApplicationPinned>): ReturnType<typeof stageApplicationPinned> {
  return pinProfile(() => stageApplicationPinned(...args));
}

async function stageApplicationPinned(
  r: MatchResult,
  config: Config,
  credential: LlmCredential,
  storeOpts: DbOption = {},
  resumeId?: string,
  /** so-07: overrides the client built from `config.sosia.command` (tests). */
  sosiaClient?: SosiaClient,
  /** so-25: overrides how Sosia is asked about the switch and the facts (tests). */
  sosiaFacts?: Pick<DraftFactsOptions, "ask" | "client">,
): Promise<ApplicationDraft> {
  if (r.tier === "red") {
    throw new Error(
      `gigradar apply: cannot draft an application for "${r.gig.title}" — its role-area tier is "red" ` +
        "(flagged clearly off-target); drafting is restricted to green/yellow-tier gigs.",
    );
  }
  if (!config.applyProfile) {
    throw new Error(
      "gigradar apply: no apply profile configured. Set up your apply profile in /config before generating a draft.",
    );
  }

  assertDraftPayEligible(r.gig, config);
  const format = resolveApplicationFormat(r.gig, config);
  // A gig folded into another by a merge drafts under the kept record, where
  // its resume override also moved.
  const key = resolveGigKey(gigKey(r.gig.sourceId, r.gig.externalId), storeOpts);
  const override = getResumeOverride(key, storeOpts);
  if (resumeId !== undefined && !config.applyProfile.resumes?.some((record) => record.id === resumeId)) {
    throw new Error(`Unknown stored resume "${resumeId}".`);
  }
  // The draft is grounded in the resume chosen for this role (an explicit
  // `resumeId`, else the owner's per-gig override, else the role-to-resume
  // rules and default). No choice means no resume grounding, never a guess.
  const choice = chooseResume(r.gig, config.applyProfile, resumeId === undefined ? override : { resumeId });
  const confirmedAnswers = listConfirmedDraftAnswers(storeOpts.db);
  // so-25: once Sosia owns the career facts they come from Sosia, or no draft
  // is made (SosiaOwnsCareerFactsError); GigRadar's own tables are not read.
  const facts = await draftCareerFacts(r.gig, config, { ...storeOpts, ...sosiaFacts });
  const generated = await generateDraft(
    r.gig, config.profile, config.applyProfile, credential, format, choice.resumeId ?? null,
    draftPayTerms(r.gig, config), config.content ?? {}, confirmedAnswers, listAvoidedDraftPhrases(storeOpts.db),
    undefined, undefined, config.outbound,
    // What public research there is (PANT-2754). Read-only: drafting itself fetches nothing.
    researchPromptBlock(key, storeOpts),
    facts?.requirements,
  );
  let content: DraftContent = choice.resumeId ? {
    ...generated,
    resumeReason: generated.resumeId ? choice.reason : `The chosen resume "${choice.label}" could not be read.`,
  } : generated;
  if (facts) content = { ...content, sosia: facts.sosia };
  const generatedAt = new Date().toISOString();
  saveDraft(key, content, { ...storeOpts, now: generatedAt });
  // so-07: behind the setting, ask Sosia the same questions and write down
  // where it differs. The draft stays GigRadar's own either way, and is
  // already saved: nothing about asking Sosia can lose it or fail staging.
  // Once Sosia owns the facts there is no answer of GigRadar's left to compare.
  if (config.sosia?.enabled && !facts) {
    try {
      const requirements = draftRequirements(content, careerSkillNames(storeOpts));
      if (requirements.length === 0) return { gig: r.gig, content, status: "draft" };
      const comparison = await compareWithSosia(requirements, sosiaClient ?? sosiaCommandClient(config.sosia!));
      const sosia = sosiaNote(comparison);
      if (stampDraftSosia(key, generatedAt, sosia, storeOpts)) content = { ...content, sosia };
      recordSosiaComparison(key, requirements.length, comparison, storeOpts);
    } catch (error) {
      // Only the error's name: a message could carry the owner's material.
      console.warn(`gigradar apply: could not record Sosia's answers for ${key} (${error instanceof Error ? error.name : "error"}).`);
    }
  }

  return { gig: r.gig, content, status: "draft" };
}

// CLI entrypoint: `npm run radar` — loads the user's local config, runs one
// scan, prints the shortlist (passers) and any per-source errors. This was
// previously an unimplemented stub (runRadar() existed and was fully tested,
// but nothing ever actually called it from the CLI) — found and fixed while
// producing a real, populated screenshot of the dashboard for the project's
// GitHub Pages site; `npm run radar` had silently done nothing since the
// project's first epic.
async function main(): Promise<void> {
  // runner-registry-and-sidecar-lifecycle epic: shared with scheduler/
  // index.ts (and, now, src/app/issues/actions.ts's retrySourceAction) via
  // register-all.ts — see that file's own doc comment for why this must
  // stay a dynamic-import call inside a function, never a static top-level
  // import of this module.
  await registerAllSources();

  const config = loadConfig();
  const { passed, errors } = await runRadar(config, {}, { credential: resolveLlmCredential() });

  if (errors.length > 0) {
    console.error(`gigradar: ${errors.length} source(s) errored:`);
    for (const e of errors) console.error(`  - ${e.sourceId}: ${e.message}`);
  }

  console.log(`gigradar: ${passed.length} gig(s) passed the gate.`);
  for (const r of passed) {
    console.log(`  [${r.tier ?? "yellow"}] ${r.gig.title} — ${r.gig.company ?? "?"} (${r.gig.sourceId})`);
  }
}

// Only run when invoked directly (`npm run radar`), not when imported by
// tests or other modules that just need runRadar()/stageApplication().
if (process.argv[1] && process.argv[1].endsWith("runner.ts")) {
  main().catch((e) => {
    console.error("gigradar: fatal error running radar:", e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
