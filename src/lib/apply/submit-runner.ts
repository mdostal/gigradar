import { postingHold } from "../forensics/screen.js";
import { applicationProblems } from "../outbound/application.js";
import { requireSafeOutbound } from "../outbound/sanitize.js";
// Carries out one submission through a SubmitAdapter, after asking
// evaluateAutoFire() (autofire.ts) whether the owner's submit policy
// allows it. One shared implementation for every trigger: the scheduler
// right after an auto-draft, approving a draft under "on-approval", and an
// explicit "submit this now" from the MCP server.
//
// Never throws: every outcome comes back as a SubmitOutcome, and failures
// also raise an issue (src/lib/notify/issues.ts). Has no config-resolving
// read of its own; the caller passes the Config it already has.
import { applicationName, needsAnswerNotice } from "../notify/application.js";
import { raiseIssue } from "../notify/issues.js";
import { ensureApplicationResearch } from "../research/public-info.js";
import { getDraft, getGig, markDraftFailed, recordApplication } from "../store/index.js";
import { getResumeOverride } from "../store/resume-overrides.js";
import { buildApplicationSnapshot, resumeEvidence } from "../store/application-snapshot.js";
import { reserveApplicationSubmission } from "../store/applications.js";
import { getSubmitAdapter, readResumeAttachment, submitReviewedApplication } from "../submit/adapter.js";
import type { ApplyProfileConfig, Config, SubmitMode } from "../types.js";
import { checkPriorApplication, describePriorApplication } from "./application-check.js";
import { evaluateAutoFire } from "./autofire.js";
import { splitJobUrls } from "./job-url.js";
import { chooseResume, resumeSubmitProblem } from "./resume-choice.js";
import { sentFromAddress } from "./sent-from.js";
import { pinProfile } from "../store/profile-context.js";

export type SubmitOutcome =
  | { status: "submitted"; mode: SubmitMode | undefined; confirmation: string }
  | { status: "not-submitted"; mode: SubmitMode | undefined; dryRun: boolean; reasons: string[] }
  | { status: "failed"; mode: SubmitMode | undefined; error: string };

export interface AttemptSubmitDeps {
  evaluateAutoFireFn?: typeof evaluateAutoFire;
  getSubmitAdapterFn?: typeof getSubmitAdapter;
  ensureResearchFn?: typeof ensureApplicationResearch;
  /** Prefix for the log lines, so the scheduler's own lines stay recognisable. */
  logPrefix?: string;
}

export function attemptSubmit(...args: Parameters<typeof attemptSubmitPinned>): Promise<SubmitOutcome> {
  return pinProfile(() => attemptSubmitPinned(...args));
}

async function attemptSubmitPinned(key: string, config: Config, applyProfile: ApplyProfileConfig, deps: AttemptSubmitDeps = {}): Promise<SubmitOutcome> {
  const evaluateAutoFireFn = deps.evaluateAutoFireFn ?? evaluateAutoFire;
  const getSubmitAdapterFn = deps.getSubmitAdapterFn ?? getSubmitAdapter;
  const logPrefix = deps.logPrefix ?? "gigradar";

  let decision: ReturnType<typeof evaluateAutoFire>;
  try {
    // PANT-2754: read the live listing first when there is no fresh research,
    // so the policy below judges today's dossier. A failed read is a dossier
    // too; the gate inside evaluateAutoFire() decides what it means.
    await (deps.ensureResearchFn ?? ensureApplicationResearch)(key, config);
    decision = evaluateAutoFireFn(key, config);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`${logPrefix}: auto-fire evaluation failed for "${key}" — ${message}`);
    await raiseIssue({
      severity: "warning",
      source: `autofire-eval:${key}`,
      title: "Auto-fire evaluation failed",
      message,
      context: { gigKey: key },
    });
    return { status: "failed", mode: undefined, error: message };
  }
  if (!decision.fired) {
    return { status: "not-submitted", mode: decision.mode, dryRun: decision.dryRun === true, reasons: decision.reasons };
  }

  const gig = getGig(key);
  const draft = getDraft(key);
  const adapter = gig ? getSubmitAdapterFn(gig.sourceId) : undefined;
  if (!gig || !draft || !adapter) {
    // Structurally shouldn't happen -- evaluateAutoFire() only returns
    // fired:true after confirming a gig, a draft, and a registered adapter
    // all exist. Defense-in-depth, not the primary mechanism.
    const error = `auto-fire decision said fire for "${key}" but the gig/draft/adapter it needs is missing.`;
    console.error(`${logPrefix}: ${error}`);
    return { status: "failed", mode: decision.mode, error };
  }

  // The status to put back if the attempt fails: a never-approved draft
  // must not come out of a failed attempt recorded as approved.
  const restoreTo = draft.status === "approved" ? "approved" : "draft";
  // Reserve the slot before sending, so overlapping runs cannot both send
  // this draft or both use the last slot under the cap. No cap => no limit.
  const cap = decision.mode === "graduated" ? decision.ruleSnapshot?.dailyCap : config.submitPolicy?.dailyCap;
  if (decision.mode === undefined || (decision.mode === "graduated" && cap === undefined)) {
    // A fired decision always names its mode, and a graduated one its rule.
    // Without them the cap is unknown, so nothing is sent.
    const error = `auto-fire decision for "${key}" fired without a mode or rule; nothing sent.`;
    console.error(`${logPrefix}: ${error}`);
    return { status: "failed", mode: decision.mode, error };
  }
  // One application per job (#367): the same job reached through another
  // channel (another gig for the same ATS job, a repost, an imported or
  // tracker-recorded application to the same employer and title) is not
  // sent again. This gig's own record is the reservation's to refuse below.
  let prior: string[];
  try {
    prior = checkPriorApplication({ gigKey: key, url: gig.url }).priorApplications
      .filter((p) => p.gigKey !== key)
      .map(describePriorApplication);
  } catch (e) {
    const error = `could not check for an earlier application to "${key}": ${e instanceof Error ? e.message : String(e)}; nothing sent.`;
    console.error(`${logPrefix}: ${error}`);
    return { status: "failed", mode: decision.mode, error };
  }
  if (prior.length > 0) {
    return { status: "not-submitted", mode: decision.mode, dryRun: false, reasons: prior };
  }
  if (!reserveApplicationSubmission(key, cap ?? Number.POSITIVE_INFINITY, { config })) {
    return {
      status: "not-submitted",
      mode: decision.mode,
      dryRun: false,
      reasons: ["could not reserve a submission slot: a daily or company cap was reached, or this application is already in flight or recorded"],
    };
  }
  let submitted = false;
  try {
    // The resume is chosen again at the moment of sending (a rule or the
    // owner's override may have changed since the draft was written), and
    // the adapter's review screen must show exactly that file, or no file
    // at all when no resume is stored.
    const latest = getDraft(key) ?? draft;
    requireSafeOutbound(applicationProblems(latest.content, gig, config.outbound));
    const stored = applyProfile.resumes ?? [];
    const choice = chooseResume(gig, applyProfile, getResumeOverride(key));
    const problem = stored.length === 0 ? undefined : resumeSubmitProblem(choice, latest.content.resumeId);
    if (problem) throw new Error(problem);
    const resume = stored.find((record) => record.id === choice.resumeId);
    // Read once: the snapshot's hash is of the very bytes the adapter gets (#689).
    const attachment = resume ? readResumeAttachment(resume) : null;
    const result = await submitReviewedApplication(adapter, gig, latest.content, applyProfile, attachment, () => {
      const hold = postingHold(getGig(key) ?? gig, config);
      if (hold) throw new Error(hold);
    });
    submitted = true;
    recordApplication(
      {
        gigKey: key,
        channel: `adapter:${adapter.id}`,
        resumeUsed: resume?.id ?? null,
        coverLetterUsed: result?.coverLetterUsed,
        answerSetUsed: result?.answerSetUsed,
        answersUsed: result?.answersUsed ?? null,
        confirmation: result?.confirmation ?? null,
        sentFrom: sentFromAddress({ sources: config.sources, applyProfile }, gig.sourceId),
        ...splitJobUrls(gig.url),
      },
      { requireDraft: true, allowInFlight: true, learnedFrom: "apply-engine", timeZone: config.profile?.timezone || "UTC", snapshot: buildApplicationSnapshot(gig, { resume: resume && attachment ? resumeEvidence(resume.id, attachment.data).resume : null }) },
    );
    console.log(`${logPrefix}: auto-fired application for "${gig.title}" (${key}).`);
    return { status: "submitted", mode: decision.mode, confirmation: result?.confirmation ?? "" };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    try {
      if (!submitted) markDraftFailed(key, message, { restoreTo });
    } catch (restoreError) {
      console.error(`${logPrefix}: could not restore draft "${key}" after a failed submit — ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
    }
    // severity "error", not "warning" -- unlike an evaluation bug above,
    // this is a real submission ATTEMPT that failed; a materially bigger
    // deal (see design-discussion.md §3.3 in the notifications-epic docs).
    await raiseIssue({
      severity: "error",
      source: `autofire-submit:${key}`,
      title: submitted ? "Application sent but recording failed" : "Auto-fire submit failed",
      message,
      context: { gigKey: key, sourceId: gig.sourceId },
      // Sent but not recorded could be sent a second time: only the owner can say. A failed send is retried or shown in the summary.
      ...(submitted ? { notify: needsAnswerNotice(key, applicationName({ role: gig.title, company: gig.company }), "It was sent, but gigradar could not record that. Mark it as sent.") } : {}),
    }).catch((issueError: unknown) => {
      console.error(`${logPrefix}: could not raise an issue for "${key}" — ${issueError instanceof Error ? issueError.message : String(issueError)}`);
    });
    return { status: "failed", mode: decision.mode, error: message };
  }
}
