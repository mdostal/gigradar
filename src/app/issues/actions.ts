"use server";

import { revalidatePath } from "next/cache";
import { actionErr, actionOk } from "@/lib/actions/result";
import { runRadar } from "@/lib/apply/runner";
import {
  checkCaptureReadiness,
  type CaptureReadiness,
} from "@/lib/auth/capture-guidance";
import {
  HUMAN_VERIFICATION_ISSUE_TITLE,
  markApplicationSent,
  resumeAfterHumanVerification,
} from "@/lib/apply/apply-loop";
import {
  closeCopilotSession,
  getCopilotPage,
  openApplyCopilotSession,
  openCopilotSession,
} from "@/lib/auth/verification-copilot-session";
import { loadConfig } from "@/lib/config/load";
import { resolveLlmCredential } from "@/lib/config/env-store";
import { readRawConfig } from "@/lib/config/save";
import {
  listIssues,
  resolveIssue,
  resolveIssuesForSource,
} from "@/lib/notify/issues";
import { recordSourceSuccess } from "@/lib/notify/outages";
import { registerAllSources } from "@/lib/sources/register-all";
import type { ActionResult } from "@/lib/actions/result";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

/**
 * Marks an issue resolved. Revalidates BOTH `/issues` (the list itself)
 * AND `/` (layout.tsx's nav badge reads `listIssues()` on every render,
 * but Next's Full Route Cache needs the explicit invalidation to actually
 * re-run that read — same convention `saveConfigAction` already
 * established for `/config`). Every route shares the same root layout, so
 * `/` is enough to cover the badge everywhere, not just the dashboard.
 */
export async function resolveIssueAction(
  id: string,
): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    resolveIssue(id);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  return actionOk(null);
}

// ---------------------------------------------------------------------------
// Verification co-pilot actions (verification-copilot epic,
// verification-copilot-browser-action story) — thin wrappers around
// verification-copilot-session.ts, reusing the exact same ActionResult<T>
// convention as resolveIssueAction above. Only reachable from an issue
// whose title is "Needs human verification" (issues-client.tsx's own
// render gate) — never a generic "open a browser" affordance for every
// issue.
// ---------------------------------------------------------------------------

/**
 * Finds `sourceId`'s RAW (possibly "env:VAR_NAME") sessionStatePath
 * setting from config.json — reads via `readRawConfig()`, never
 * `loadConfig()`, same "raw everywhere except the actual pipeline resolve
 * step" rule this codebase holds everywhere else (CLAUDE.md's Secret
 * handling section). Mirrors profile-assist/actions.ts's own
 * `rawSessionStatePathFor()`.
 */
function rawSessionStatePathFor(sourceId: string): string | undefined {
  const raw = readRawConfig();
  const sources = Array.isArray(raw.sources) ? raw.sources : [];
  const entry = sources.find(
    (s): s is Record<string, unknown> =>
      typeof s === "object" &&
      s !== null &&
      (s as Record<string, unknown>).id === sourceId,
  );
  const settings =
    entry && typeof entry.settings === "object" && entry.settings !== null
      ? (entry.settings as Record<string, unknown>)
      : undefined;
  const value = settings?.sessionStatePath;
  return typeof value === "string" ? value : undefined;
}

/**
 * Wraps `openCopilotSession()`: resolves `sourceId`'s raw sessionStatePath
 * setting from config, then opens the co-pilot browser on `blockedUrl`.
 * `openCopilotSession()` itself never throws a generic message — its
 * errors already name the exact failure — so this action's `catch` just
 * carries that message through verbatim.
 *
 * No `revalidatePath()` call: opening a session only creates in-memory
 * Playwright state, nothing on disk `/issues`' render depends on — same
 * reasoning `startCaptureAction()` (config/actions.ts) already documents
 * for its own identical case.
 */
export async function openCopilotSessionAction(
  sourceId: string,
  blockedUrl: string,
): Promise<ActionResult<{ sessionId: string }>> {
  enterProfile(await renderedProfile());
  const sessionStatePathSetting = rawSessionStatePathFor(sourceId);
  if (!sessionStatePathSetting) {
    return actionErr(
      new Error(
        `gigradar issues: source "${sourceId}" has no captured session yet — capture a login for it in /config first.`,
      ),
    );
  }

  try {
    const { sessionId } = await openCopilotSession(
      sourceId,
      blockedUrl,
      sessionStatePathSetting,
    );
    return actionOk({ sessionId });
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Wraps `checkCaptureReadiness()` (capture-guidance.ts, reused AS-IS — its
 * prompt is already generic enough to cover "still showing a verification
 * challenge," see design-discussion.md §3) against the co-pilot session's
 * current page. ADVISORY ONLY: never closes the session, never resolves
 * the issue — same discipline `checkCaptureReadinessAction()`
 * (config/actions.ts) already established for the identical UI pattern on
 * Capture Login.
 */
export async function checkCopilotReadinessAction(
  sessionId: string,
  sourceId: string,
): Promise<ActionResult<CaptureReadiness>> {
  enterProfile(await renderedProfile());
  const credential = resolveLlmCredential();
  if (!credential) {
    return actionErr(
      new Error(
        "No Anthropic API key configured — set one in Config before checking readiness.",
      ),
    );
  }

  try {
    const page = getCopilotPage(sessionId);
    const readiness = await checkCaptureReadiness(page, sourceId, credential);
    return actionOk(readiness);
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * "I'm done": closes the co-pilot session AND resolves the issue —
 * ALWAYS both together, never one without the other (see this story's own
 * acceptance criteria). `closeCopilotSession()` is documented as
 * idempotent/never-throwing; `resolveIssue()` can throw (unknown id), in
 * which case the session is still closed (real browser resource cleanup
 * must never depend on the issue-store write succeeding) but the specific
 * error is surfaced rather than silently swallowed.
 */
export async function finishCopilotSessionAction(
  sessionId: string,
  issueId: string,
): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  await closeCopilotSession(sessionId);

  try {
    resolveIssue(issueId);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  return actionOk(null);
}

// ---------------------------------------------------------------------------
// Apply co-pilot (PANT-1867): the same co-pilot, opened on an application
// that stopped on a CAPTCHA, a Cloudflare check or an emailed security
// code. The queue item and URL come from the issue as stored, never from
// the client. "I'm done" closes the window, resolves the issue and puts
// the parked application back in the queue (resumeAfterHumanVerification(),
// which leaves an item that may already have been sent for the owner to
// check instead).
// ---------------------------------------------------------------------------

/** The parked application an open apply-verification issue points at. */
function applyVerificationTarget(issueId: string): {
  queueId: number;
  blockedUrl: string;
} {
  const issue = listIssues({ open: true }).find((i) => i.id === issueId);
  if (!issue) throw new Error("gigradar issues: this issue is no longer open.");
  const queueId = issue.context?.applyQueueId;
  const blockedUrl = issue.context?.blockedUrl;
  if (
    issue.title !== HUMAN_VERIFICATION_ISSUE_TITLE ||
    typeof queueId !== "number" ||
    typeof blockedUrl !== "string"
  ) {
    throw new Error(
      "gigradar issues: this issue is not an application waiting on human verification.",
    );
  }
  return { queueId, blockedUrl };
}

/** Opens the co-pilot browser on the application form the issue's queue item stopped on. */
export async function openApplyCopilotAction(
  issueId: string,
): Promise<ActionResult<{ sessionId: string; sessionKey: string }>> {
  enterProfile(await renderedProfile());
  try {
    const { queueId, blockedUrl } = applyVerificationTarget(issueId);
    const { sessionId, sourceId } = await openApplyCopilotSession(
      queueId,
      blockedUrl,
    );
    return actionOk({ sessionId, sessionKey: sourceId });
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Finishing the co-pilot for an application closes the window (whatever
 * else fails) and resolves the issue. The owner says how it ended:
 * - `"requeue"`: the challenge is cleared and the application was not sent;
 *   the parked item goes back in the queue (resumeAfterHumanVerification()).
 * - `"sent"`: the owner finished and sent the form in that window; it is
 *   recorded as sent (markApplicationSent()) so it is never sent again.
 */
export async function finishApplyCopilotAction(
  sessionId: string,
  issueId: string,
  how: "requeue" | "sent" = "requeue",
): Promise<ActionResult<{ resumed: boolean; note: string }>> {
  enterProfile(await renderedProfile());
  await closeCopilotSession(sessionId);
  let outcome: { resumed: boolean; note: string };
  try {
    const { queueId } = applyVerificationTarget(issueId);
    if (how === "sent") {
      markApplicationSent(queueId);
      resolveIssue(issueId);
      revalidatePath("/");
      revalidatePath("/apply");
      revalidatePath("/");
      return actionOk({
        resumed: false,
        note: "Recorded as sent. It will not be sent again.",
      });
    }
    const resumed = resumeAfterHumanVerification(queueId);
    outcome = resumed.resumed
      ? { resumed: true, note: "The application is back in the queue." }
      : {
          resumed: false,
          note: `The application was not requeued: ${resumed.reason}.`,
        };
    resolveIssue(issueId);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  revalidatePath("/apply");
  revalidatePath("/");
  return actionOk(outcome);
}

// ---------------------------------------------------------------------------
// "Retry now" (source-status-features epic, inline-issue-actions story) —
// the real ACTION this page was missing: instead of only ever being able to
// "mark resolved" a "Source fetch failed" / "Needs human verification"
// issue, re-run THAT ONE source's fetch right now and report what actually
// happened. On success, resolves every open issue for that source the same
// way the scheduler's own auto-resolve loop does (resolveIssuesForSource())
// -- no need to wait for the next scheduled cycle to confirm a fix (e.g.
// right after Capture Login) worked.
// ---------------------------------------------------------------------------

export interface RetrySourceResult {
  ok: true;
  foundCount: number;
}

/**
 * Resolves the FULL config via `loadConfig()` (this action genuinely runs
 * the pipeline for one source -- the "resolving is the exception" case
 * CLAUDE.md's Secret handling section carves out, same as the scheduler's
 * own runRadarFn call) and re-fetches ONLY `sourceId`, ignoring every other
 * source's enabled state. Persists via the same `runRadar()`/`recordScan()`
 * path a real scheduled cycle uses, so a newly found gig actually shows up
 * on the dashboard, not just a dry-run preview (contrast
 * `testCustomSourceExtractionAction()` in config/actions.ts, which
 * deliberately never persists).
 *
 * A thrown/returned error's message is a `src.fetch()`-authored string --
 * same convention every other action in this file already follows -- never
 * a resolved secret (no code path here ever returns `runOpts.credential` or
 * any config value that isn't already a public-shaped error string).
 *
 * runner-registry-and-sidecar-lifecycle epic: `registerAllSources()` is
 * called FIRST, unconditionally -- this is a Next.js Server Action, and
 * unlike the CLI/scheduler/MCP entry points, the app-server process has no
 * other startup hook that ever registers the adapter modules. Without
 * this, `runRadar()` below reports "no such registered source" for every
 * genuinely valid, already-configured source (live-verified this session
 * against "fractionus" before this fix).
 */
export async function retrySourceAction(
  sourceId: string,
): Promise<ActionResult<RetrySourceResult>> {
  enterProfile(await renderedProfile());
  await registerAllSources();
  const config = loadConfig();
  const source = config.sources.find((s) => s.id === sourceId);
  if (!source) {
    return actionErr(
      new Error(`gigradar issues: no source configured with id "${sourceId}".`),
    );
  }

  const singleSourceConfig = {
    ...config,
    sources: [{ ...source, enabled: true }],
  };

  try {
    const result = await runRadar(
      singleSourceConfig,
      {},
      { credential: resolveLlmCredential(), fullConfig: config },
    );
    const failure = result.errors.find((e) => e.sourceId === sourceId);
    if (failure) {
      return actionErr(new Error(failure.message));
    }

    resolveIssuesForSource(sourceId);
    recordSourceSuccess(sourceId, "scan");
    revalidatePath("/");
    return actionOk({ ok: true, foundCount: result.results.length });
  } catch (e) {
    return actionErr(e);
  }
}
