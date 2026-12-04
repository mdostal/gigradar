"use server";

import { revalidatePath } from "next/cache";
import { getGig, getInterviewPrep, recordScanCycle, saveInterviewPrep, setRankBucket, setStatus } from "@/lib/store";
import type { GigStatus } from "@/lib/store";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { runRadar, stageApplication } from "@/lib/apply/runner";
import { generatePrepPacket, type PrepPacketContent } from "@/lib/apply/prep";
import { loadRelationshipHistory } from "@/lib/people";
import { loadConfig } from "@/lib/config/load";
import { resolveLlmCredential } from "@/lib/config/env-store";
import { readRawConfig } from "@/lib/config/save";
import { ConfigSchema } from "@/lib/config/schema";
import { reconcileGoFractionalStatuses, type ReconciliationResult } from "@/lib/sources/gofractional-status";
import { registerAllSources } from "@/lib/sources/register-all";
import { reconcileWellfoundStatuses } from "@/lib/sources/wellfound-status";
import type { MatchResult, RankBucketAssignment } from "@/lib/types";

/**
 * Server Action wrapping `setStatus()` — the status-change control on the
 * dashboard's rows calls this. Establishes the shared Server Action
 * convention this epic's other Server Action (config-save, a later story)
 * reuses: a typed `{ok:true,data}|{ok:false,error}` return (see
 * src/lib/actions/result.ts) instead of letting `setStatus()`'s throw on an
 * unknown key cross the client/server boundary as an unhandled 500, AND an
 * explicit `revalidatePath()` call after every successful mutation.
 *
 * The `revalidatePath()` call is load-bearing, not decorative: without it,
 * Next's App Router can serve "/" from its Full Route Cache after a
 * production build (`next build && next start`), so a status change can
 * silently fail to show after a reload even though `setStatus()` itself
 * succeeded — this exact divergence is why this story required verifying
 * under both `next dev` and `next build && next start`, not just dev's
 * looser caching.
 *
 * dashboard-redesign story: marking a gig "applied" also best-effort
 * auto-generates its prep packet when `Config.autoPrepOnApply` is on and
 * one doesn't already exist yet (`getInterviewPrep()` check — never
 * regenerates/overwrites one the owner may have since edited-by-hand
 * expectations around, though today nothing edits a packet in place).
 * AWAITED, not fire-and-forget: the row's status `<select>` is already
 * disabled for the duration of this action (dashboard-client.tsx's
 * `isPending`), so the extra LLM-call latency rides the same "this was
 * already a pending mutation" UX cost — and awaiting means the
 * `revalidatePath()` below picks up the freshly-generated packet
 * immediately, no separate refresh/poll needed. A generation failure
 * (missing API key, LLM error) is swallowed here: the status change is
 * the one thing that MUST succeed, same discipline `notifyOnGreenMatch`'s
 * own notification-failure handling uses.
 */
export async function updateGigStatusAction(
  key: string,
  status: GigStatus,
): Promise<ActionResult<{ key: string; status: GigStatus }>> {
  try {
    setStatus(key, status);
  } catch (e) {
    return actionErr(e);
  }

  if (status === "applied") {
    const config = ConfigSchema.safeParse(readRawConfig());
    if (config.success && config.data.autoPrepOnApply && !getInterviewPrep(key)) {
      await runPrepPacketGeneration(key).catch(() => {
        // Best-effort — see doc comment above. runPrepPacketGeneration()
        // already returns an {ok:false} ActionResult for its own known
        // failure modes rather than throwing; this catch only guards
        // against something genuinely unexpected.
      });
    }
  }

  revalidatePath("/");
  revalidatePath("/gigs");
  return actionOk({ key, status });
}

/**
 * rank-buckets epic, rank-bucket-filter-and-confirm-everywhere story. The
 * FIRST real confirm/override control in this codebase (ai-verify's own
 * `aiFlags` is read-only today) — accepting an AI-suggested bucket, or
 * manually reassigning a gig to any of that group's own configured
 * buckets, both land here. Mirrors updateGigStatusAction()'s exact
 * convention: a typed ActionResult, revalidatePath() after success.
 * `source`/`confirmed` are always stamped `"manual"`/`true` here — this
 * action is BY DEFINITION the owner acting, never a re-run of the AI or
 * rule evaluator.
 */
export async function confirmRankBucketAction(key: string, groupId: string, bucket: string | null): Promise<ActionResult<{ key: string; groupId: string; assignment: RankBucketAssignment }>> {
  const assignment: RankBucketAssignment = { bucket, source: "manual", confirmed: true };
  try {
    setRankBucket(key, groupId, assignment);
  } catch (e) {
    return actionErr(e);
  }

  revalidatePath("/");
  revalidatePath("/gigs");
  return actionOk({ key, groupId, assignment });
}

// ---------------------------------------------------------------------------
// Bulk "mark as applied elsewhere" (dashboard-drafts-data-integrity epic,
// mark-applied-elsewhere-bulk-action story). The manual fallback for the 9
// of ~13 sources with no real status-reconciliation adapter (see this
// epic's docs/design-discussion.md §4) -- lets the owner clear gigs they
// applied to directly on a platform gigradar can't sync status from.
//
// Deliberately calls setStatus() directly rather than looping
// updateGigStatusAction() per key: that action's own "applied" branch
// fires a REAL LLM interview-prep generation (autoPrepOnApply) as a
// side effect, correct for a single, gigradar-driven application but
// wrong here -- bulk-marking N gigs "already applied outside gigradar"
// should never silently trigger N real LLM calls the owner didn't ask
// for. A single revalidatePath() after the loop, not one per key.
// ---------------------------------------------------------------------------

export async function bulkMarkAppliedElsewhereAction(keys: string[]): Promise<ActionResult<{ updated: number; errors: { key: string; message: string }[] }>> {
  const errors: { key: string; message: string }[] = [];
  let updated = 0;
  for (const key of keys) {
    try {
      setStatus(key, "applied");
      updated++;
    } catch (e) {
      errors.push({ key, message: e instanceof Error ? e.message : String(e) });
    }
  }
  revalidatePath("/");
  revalidatePath("/gigs");
  return actionOk({ updated, errors });
}

// ---------------------------------------------------------------------------
// "Generate draft" (`draft-review-ui` story, `assisted-apply-drafting`
// epic) — the dashboard row action that calls the real `stageApplication()`
// (src/lib/apply/runner.ts) for a green/yellow-tier gig. The button itself
// is never rendered for a tier='red' row at all (dashboard-draft.ts's
// canGenerateDraft(), used by dashboard-client.tsx) — this action is a
// second, server-side line of defense, not the only guardrail: even a
// direct call here for a red-tier gig still hits stageApplication()'s own
// throw, surfaced verbatim below, never silently accepted.
// ---------------------------------------------------------------------------

/**
 * Specific, actionable error when no Anthropic API key is set — mirrors
 * `src/app/config/actions.ts`'s `MISSING_API_KEY_ERROR`, reworded for this
 * action's own context (drafting, not resume extraction), never a generic
 * Anthropic SDK authentication failure.
 */
const MISSING_API_KEY_ERROR =
  'gigradar apply: no Anthropic API key is set. Enter one in the "Anthropic API key" field on /config, then try again.';

/**
 * Resolves the LLM credential via `resolveLlmCredential()` — freshly, on
 * every call, exactly like `extractProfileFromResumeAction`
 * (src/app/config/actions.ts) — never `process.env` directly and never a
 * module-scope constant. This Next.js Server Action request path never
 * populates `process.env` from `.env` the way the CLI/cron path
 * (`loadConfig()`) does; see draft.ts's/runner.ts's own header comments for
 * why `generateDraft()`/`stageApplication()` take `credential` as a REQUIRED,
 * caller-resolved parameter rather than resolving it themselves.
 *
 * The `Config` `stageApplication()` needs is built the same
 * non-resolving way `/` and `/config` already read config.json
 * (`readRawConfig()`, src/lib/config/save.ts) — NEVER `loadConfig()`,
 * which both mutates `process.env` as a side effect (loading `.env`) and
 * eagerly resolves every configured source's `"env:VAR_NAME"` settings
 * references, which could throw for a source wholly unrelated to drafting.
 * `readRawConfig()`'s raw document is validated against the same
 * `ConfigSchema` `saveConfig()` uses, so `stageApplication()` still gets a
 * genuinely well-typed `Config` — just without either side effect. Neither
 * `profile` nor `applyProfile` fields ever hold an `"env:"` reference (only
 * `SourceConfig.settings` does — see schema.ts), so skipping that
 * resolution step changes nothing `generateDraft()` actually reads.
 *
 * `stageApplication()`'s own two guardrail errors (tier='red', missing
 * `applyProfile`) are caught and returned VERBATIM via `actionErr()` — this
 * is exactly what surfaces "the specific, actionable error from
 * stageApplication() (pointing at /config)" in the dashboard UI, never a
 * generic failure message.
 */
export async function generateDraftAction(key: string, resumeId?: string): Promise<ActionResult<{ gigKey: string }>> {
  const gig = getGig(key);
  if (!gig) {
    return actionErr(new Error(`gigradar apply: no gig found for key "${key}".`));
  }

  const credential = resolveLlmCredential();
  if (!credential) {
    return actionErr(new Error(MISSING_API_KEY_ERROR));
  }

  const parsedConfig = ConfigSchema.safeParse(readRawConfig());
  if (!parsedConfig.success) {
    return actionErr(
      new Error(
        "gigradar config: your saved configuration is incomplete or invalid — check /config before generating a draft.",
      ),
    );
  }

  const matchResult: MatchResult = {
    gig,
    pass: true,
    reasons: [],
    score: 1,
    tier: gig.tier,
    matchedProfiles: gig.matchedProfileIds ?? [],
  };

  try {
    // resume-store-multi-resume-and-tailoring story: `resumeId` (optional
    // -- a specific stored resume the caller wants THIS draft grounded
    // in) is threaded straight through to stageApplication()/
    // generateDraft(), which fall back to the first stored resume when
    // omitted, byte-identical to the old single-resume default.
    await stageApplication(matchResult, parsedConfig.data, credential, {}, resumeId);
  } catch (e) {
    return actionErr(e);
  }

  revalidatePath("/drafts");
  return actionOk({ gigKey: key });
}

// ---------------------------------------------------------------------------
// "Generate prep packet" (career-crm epic, prep-packet-ui story) — the
// dashboard row action that calls generatePrepPacket() (src/lib/apply/prep.ts)
// for ANY tracked gig (no tier restriction — unlike generateDraftAction
// above, a prep packet is read-only analysis, not a real application
// artifact, so there's no red-tier guardrail to enforce). Mirrors
// generateDraftAction()'s exact apiKey/config-resolution discipline.
// ---------------------------------------------------------------------------

/**
 * Resolves the gig + the current `Profile`/`ApplyProfileConfig` (via
 * `readRawConfig()`, same non-resolving read `generateDraftAction()` uses
 * and for the same reason — see that action's own doc comment) + the BYOK
 * Anthropic key (via `readEnvVar()`, never `process.env`), calls
 * `generatePrepPacket()`, persists via `saveInterviewPrep()`.
 * `applyProfile` is optional here (unlike `generateDraftAction()`, which
 * requires it) — a prep packet's fit/gap analysis is still meaningful from
 * `Profile` alone. No `revalidatePath()` here — callers own that, since
 * `updateGigStatusAction`'s best-effort auto-prep call below already does
 * its own regardless of whether generation succeeded.
 */
async function runPrepPacketGeneration(key: string, resumeId?: string): Promise<ActionResult<PrepPacketContent>> {
  const gig = getGig(key);
  if (!gig) {
    return actionErr(new Error(`gigradar career-crm: no gig found for key "${key}".`));
  }

  const credential = resolveLlmCredential();
  if (!credential) {
    return actionErr(new Error(MISSING_API_KEY_ERROR));
  }

  const parsedConfig = ConfigSchema.safeParse(readRawConfig());
  if (!parsedConfig.success) {
    return actionErr(
      new Error(
        "gigradar config: your saved configuration is incomplete or invalid — check /config before generating a prep packet.",
      ),
    );
  }

  let content: PrepPacketContent;
  try {
    // resume-store-multi-resume-and-tailoring story: `resumeId` (optional)
    // selects which stored resume the packet's parseabilityIssues check
    // targets -- omitted falls back to the first stored resume. When 2+
    // resumes are on file, the SAME call also scores every one of them
    // against this gig (see PrepPacketContent.resumeSuggestion), regardless
    // of `resumeId`.
    // People and company memory (#301): load who we dealt with before generating.
    const relationshipHistory = await loadRelationshipHistory(gig.key);
    content = await generatePrepPacket(gig, parsedConfig.data.profile, parsedConfig.data.applyProfile, credential, resumeId, { relationshipHistory });
  } catch (e) {
    return actionErr(e);
  }

  saveInterviewPrep(key, content);
  return actionOk(content);
}

export async function generatePrepPacketAction(key: string, resumeId?: string): Promise<ActionResult<PrepPacketContent>> {
  const result = await runPrepPacketGeneration(key, resumeId);
  if (result.ok) revalidatePath("/");
  return result;
}

// ---------------------------------------------------------------------------
// GoFractional status reconciliation (product-review-followups epic,
// status-reconciliation-from-platforms story, first source). Dashboard
// button action -- resolves the FULL config via loadConfig() (this action
// genuinely needs the real, working session-state settings, same
// "resolve here, never echo back" discipline runPrepPacketGeneration()'s
// own credential resolution above already follows) and hands the resolved
// "gofractional" source entry to reconcileGoFractionalStatuses(), which
// scrapes the owner's own real application-status dashboard and updates
// any locally-tracked gig whose status has genuinely changed.
// ---------------------------------------------------------------------------

export async function reconcileGoFractionalStatusesAction(): Promise<ActionResult<ReconciliationResult>> {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    return actionErr(e);
  }

  const source = config.sources.find((s) => s.id === "gofractional");
  if (!source) {
    return actionErr(new Error('gigradar status-reconciliation: no "gofractional" source configured.'));
  }

  try {
    const result = await reconcileGoFractionalStatuses(source);
    if (result.updated.length > 0) {
      revalidatePath("/");
      revalidatePath("/gigs");
    }
    return actionOk(result);
  } catch (e) {
    return actionErr(e);
  }
}

// ---------------------------------------------------------------------------
// Wellfound status reconciliation (product-review-followups epic,
// status-reconciliation-from-platforms story, second source). Same shape
// as reconcileGoFractionalStatusesAction() above.
// ---------------------------------------------------------------------------

export async function reconcileWellfoundStatusesAction(): Promise<ActionResult<ReconciliationResult>> {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    return actionErr(e);
  }

  const source = config.sources.find((s) => s.id === "wellfound");
  if (!source) {
    return actionErr(new Error('gigradar status-reconciliation: no "wellfound" source configured.'));
  }

  try {
    const result = await reconcileWellfoundStatuses(source);
    if (result.updated.length > 0) {
      revalidatePath("/");
      revalidatePath("/gigs");
    }
    return actionOk(result);
  } catch (e) {
    return actionErr(e);
  }
}

// ---------------------------------------------------------------------------
// Sweep now (dashboard-drafts-data-integrity epic, sonar-sweep-header-widget
// story). The manual, on-demand counterpart to the scheduler's own scheduled
// runRadarFn() cycle (src/scheduler/index.ts) -- runs a real scan across
// every configured source right now. Same loadConfig()+runRadar() call
// shape as the MCP server's run_scan tool (src/mcp/server.ts's
// handleRunScan(), "the ONE [MCP] tool allowed to call loadConfig()" per
// that file's own comment -- scoped to MCP's 5 tools, not a repo-wide
// restriction; this app's Server Actions already call loadConfig()
// elsewhere, e.g. reconcileGoFractionalStatusesAction() above). Returns
// counts/error strings ONLY, matching run_scan's own safe return contract
// -- never a resolved secret, per CLAUDE.md's Secret handling section.
// ---------------------------------------------------------------------------

export interface SweepResult {
  passedCount: number;
  newCount: number;
  errors: { sourceId: string; message: string }[];
}

export async function sweepNowAction(): Promise<ActionResult<SweepResult>> {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    return actionErr(e);
  }

  try {
    // Same fix as issues/actions.ts's retrySourceAction(): the app-server
    // process has no startup hook that registers the adapter modules, so
    // without this every configured source reports "no such registered
    // source" (live-reproduced on a clean `next start`, 7 of 7 sources).
    await registerAllSources();
    const { passed, errors, newlyInsertedKeys } = await runRadar(config, {}, { credential: resolveLlmCredential() });
    // status-strip-reflects-cycle-completion story: a manual "Sweep now"
    // is a real, complete cycle across every enabled source exactly like
    // the scheduler's own scheduled cycle (src/scheduler/index.ts's
    // runCycle()) -- unlike that path there's no BackoffTracker here (a
    // manual sweep always attempts every enabled source), so
    // incompleteSourceIds is just runRadar()'s own real errors[], with no
    // backoff-skip concept to add. See store/scan-cycles.ts's own doc
    // comment for what this signal feeds.
    recordScanCycle({
      sourcesTotal: config.sources.filter((s) => s.enabled).length,
      incompleteSourceIds: errors.map((e) => e.sourceId),
    });
    // real-app-diagnosability epic follow-up. A manual "Sweep now"'s own
    // per-source errors live inside a SUCCESSFUL ActionResult (`errors[]`
    // below) -- actionErr()'s own new logging (see that function's doc
    // comment) never sees them, since this action itself doesn't fail.
    // Live-discovered gap: a real sweep that failed 8 of 10 sources left
    // zero durable trace anywhere once its in-app toast was dismissed.
    // Mirrors scheduler/index.ts's own identical "N source(s) errored"
    // logging convention so a manual sweep is exactly as diagnosable as a
    // scheduled one.
    if (errors.length > 0) {
      console.error(`gigradar sweep now: ${errors.length} source(s) errored this cycle:`);
      for (const e of errors) console.error(`  - ${e.sourceId}: ${e.message}`);
    }
    revalidatePath("/");
    revalidatePath("/gigs");
    revalidatePath("/today");
    return actionOk({
      passedCount: passed.length,
      newCount: newlyInsertedKeys.length,
      errors: errors.map((e) => ({ sourceId: e.sourceId, message: e.message })),
    });
  } catch (e) {
    return actionErr(e);
  }
}
