import { postingHold } from "../forensics/screen.js";
import { evaluateCompanyCap } from "./company-caps.js";
import { recordEmployerHold } from "../store/company-slots.js";
import { activeCompanyHolds, deferForCompany } from "../store/company-policies.js";
// The apply loop: the queue, the engine and the stores wired together.
//
//   enqueueGigForApply()  a gig goes into the persistent queue
//   runNextApplication()  one queued item: claim -> engine -> record
//   drainApplyQueue()     runNextApplication() until the platform has nothing left to do today
//   answerNeeded()        the owner answers an inbox question: saved to answer memory, waiting items requeued
//   applyOverview()       what is queued, what is waiting on the owner, what happened
//
// The engine (./engine) is pure orchestration over ports; this file is where
// those ports meet the real things: answer memory, the submit policy
// (evaluateAutoFire(), the one decision engine), the needs-answer inbox, the
// consent log, the result log and the applications table. Nothing here
// touches a browser: the caller supplies `openActuator`.
//
// What this file guarantees, whatever the driver does:
// - the kill switch stops the loop before anything is claimed or opened;
// - a gig whose submit mode is "manual" is never opened (recorded `blocked`);
// - the form is submitted only when evaluateAutoFire() says so, and only
//   while this lane still holds the item's lease;
// - a `submitted` result is recorded as an application, so dedupe and the
//   daily cap see it on every channel;
// - an item whose earlier attempt was interrupted is never re-opened unchecked;
// - every attempt has a row in the result log from the moment it starts.
import { normalizeTopic, recallAnswers, rememberAnswer, type ApplicantAnswer } from "./answer-memory.js";
import { answerQuestionKey } from "./answer-question.js";
import { checkApplicationResearchGate, ensureApplicationResearch, type ResearchGateResult } from "../research/public-info.js";
import { evaluateAutoFire } from "./autofire.js";
import { sweepResumeCopies, writeResumeCopy, type ResumeCopy } from "./resume-copies.js";
import { chooseResume, tailorsResumePerApplication } from "./resume-choice.js";
import { readRawConfig } from "../config/save.js";
import { resumeCareerFacts } from "../sosia/resume.js";
import type { TailoredResumeRecord } from "../store/tailored-resumes.js";
import { resumeHeaderFromConfig, tailoredResumeFile, tailorResume, tailoringFallbackReason, type ResumeHeader } from "../documents/tailored-resume.js";
import { loadBaseResume } from "../documents/base-resume.js";
import { findDuplicateApplication } from "./dedupe.js";
import { applyTargetUrl, splitJobUrls } from "./job-url.js";
import { sentFromAddress } from "./sent-from.js";
import {
  registerBuiltinAtsDrivers,
  resolveAtsDriver,
  runApplyItem,
  type ApplyKnowledge,
  type ApplyResult,
  type FormActuator,
  type OpenPage,
} from "./engine/index.js";
import { effectiveAnnualPostedPay } from "../matching/posted-pay.js";
import { configuredAsk, postedAsk, privatePayPriority } from "./pay.js";
import { computeSlotBudget, type ApplyPolicyConfig } from "./pacing.js";
import { effectivePlatformLimit, nextApplyItem, platformForUrl, recordApplyResult, remainingToday, type EffectivePlatformLimit } from "./queue.js";
import { resolveSubmitMode } from "./submit-policy.js";
import { profileReuseNotice } from "../accounts/ats.js";
import { applicationName, needsAnswerNotice } from "../notify/application.js";
import { raiseIssue } from "../notify/issues.js";
import { readOnlyRefusal } from "../sosia/switch.js";
import { writeBackOwnerAnswer, type CareerIngestReport } from "../career-graph/ingest.js";
import { careerGraphRequirements } from "../career-graph/requirements.js";
import { listStuckApplications, stuckMessage, type StuckItem } from "./stuck.js";
import { signedOutBoards } from "./signed-out.js";
import {
  applyTally,
  enqueueApplication,
  extendApplyLease,
  getDraft,
  getDb,
  getApplyItem,
  getGig,
  getPlatformHold,
  gigsWithRecordedApplication,
  markApplyItemSent,
  requeueApplyItem,
  listApplicantAnswers,
  listApplyQueue,
  listApplyPlatformSignals,
  listNeedsAnswer,
  logConsent,
  raiseNeedsAnswer,
  recordApplication,
  requeueAnswered,
  resolveNeedsAnswer,
  scoreUnscoredGig,
  startApplyAttempt,
  submissionsOnDay,
  withTransaction,
  type DbOption,
  type StoredApplyQueueItem,
  type StoredNeedsAnswer,
} from "../store/index.js";
import { getResumeOverride } from "../store/resume-overrides.js";
import { buildApplicationSnapshot, resolveResumeEvidence, resumeEvidence, type ResumeEvidence } from "../store/application-snapshot.js";
import { platformLimitsByPlatform, type PlatformLimits } from "../store/platform-limits.js";
import { readResumeAttachment } from "../submit/adapter.js";
import type { Config, Gig, ResumeRecord } from "../types.js";

export interface ApplyLoopOptions extends DbOption {
  platform: string;
  /**
   * The owner's config, or a function that reads it. A function is called
   * once per item, so the kill switch, dry run or a policy change made while
   * a drain is running reaches the very next item.
   */
  config: Config | (() => Config);
  /** Opens whatever will drive the browser for this item. Called at most once per item, never for an item that is not opened. */
  openActuator(item: StoredApplyQueueItem): FormActuator | Promise<FormActuator>;
  /** Names this runner in the queue lease and the result log. */
  lane?: string;
  /** Scheduled runs retry policy-deferred items on a later day. */
  policyRetryAt?: () => string;
  now?: () => string;
  /**
   * The run stopped on a CAPTCHA, a Cloudflare check or an emailed security
   * code, with the page still open and filled. Return true to keep that
   * page for a person (the caller then closes it); otherwise it is closed.
   * A headless runner leaves this unset: nobody can take over its page.
   */
  handOff?(item: StoredApplyQueueItem, verification: NonNullable<ApplyResult["humanVerification"]>, actuator: FormActuator): boolean | Promise<boolean>;
  /** Tailor a resume to each listing in this run, or do not, whatever the config says (tailorsResumePerApplication()). */
  tailorResumePerApplication?: boolean;
  /**
   * The header of a tailored resume (`applyProfile.tailoring`). Defaults to
   * the unresolved config document (readRawConfig()): an `env:` value is
   * left off the resume, never resolved onto it.
   */
  resumeHeader?: () => ResumeHeader;
  /** Where tailored resume PDFs are written for upload. Defaults to the data dir. */
  tailoredResumeDir?: string;
  /** Passed through to the engine (tests shorten the post-submit wait). */
  settle?: { attempts?: number; delayMs?: number; sleep?(ms: number): Promise<void> };
  /** The public research gate (PANT-2754). Default: ensureApplicationResearch(). */
  research?(gigKey: string, config: Config, opts: DbOption & { now?: string }): Promise<ResearchGateResult>;
}

export type ApplyLoopStep =
  | { ran: false; reason: "kill-switch" | "cap-reached" | "deferred" | "in-flight" | "empty"; detail: string; availableAt: string | null }
  | { ran: true; item: StoredApplyQueueItem; attemptId: number; result: ApplyResult; ignored: boolean; deferredUntil: string | null; resumeTailoring: ResumeTailoringOutcome };

/** What became of the per-application resume in one run. */
export interface ResumeTailoringOutcome {
  /** Whether this run was to tailor a resume to the listing. */
  requested: boolean;
  /** The tailored resume given to the form; null when the stored resume choice was used, or the run stopped first. */
  tailoredResumeId: number | null;
  /** Why a requested resume was not used; null when it was, or none was requested. */
  reason: string | null;
}

const nowIso = (opts: { now?: () => string }): string => opts.now?.() ?? new Date().toISOString();

/**
 * Whether an answer to this question is about one posting rather than a
 * standing fact about the owner: any long free-text prompt, and a short
 * one that asks about this company, role or team ("Why do you want to work
 * here?"). Choice questions are always standing facts.
 */
export function isPostingQuestion(kind: string, label: string): boolean {
  if (kind === "textarea") return true;
  if (kind !== "text") return false;
  return /\bwhy\b|\bcover letter\b|\b(interest(ed|s)?|excites?|appeals?|attract(s|ed)?)\b.*\b(us|our|this|here|role|position|company|team)\b|\babout (us|this (role|position|job|company))\b/i.test(label);
}

/** Category that marks a saved answer as written for one posting only. */
export const postingCategory = (gigKey: string): string => `posting:${gigKey}`;
const isPostingCategory = (category: string | null | undefined): boolean => category?.startsWith("posting:") === true;

/**
 * What the engine may put on a form for one gig: the contact details the
 * owner configured, and saved answers.
 *
 * No name is taken from `profile.name`: that is a display name, not
 * necessarily the name the owner applies under, and forms ask for a legal
 * one. A name question is answered from answer memory like any other, so
 * the first form that asks puts it in the inbox once.
 *
 * An answer written for one posting ("why this company?") is only recalled
 * for that posting.
 */
export function applyKnowledgeFromConfig(config: Config, opts: DbOption & { gigKey?: string } = {}): ApplyKnowledge {
  const profile: Record<string, string> = {};
  const apply = config.applyProfile;
  if (apply?.email) profile.email = apply.email;
  if (apply?.phone) profile.phone = apply.phone;
  if (apply?.linkedInUrl) profile.linkedin = apply.linkedInUrl;
  const gig = opts.gigKey === undefined ? undefined : getGig(opts.gigKey, { db: opts.db });
  const own = opts.gigKey === undefined ? undefined : postingCategory(opts.gigKey);
  return {
    profile,
    rateAsks: {
      hourly: gig ? postedAsk(gig, "hour") ?? configuredAsk(gig, config, "hour") : config.applicationTerms?.hourlyAsk,
      annual: gig ? postedAsk(gig, "year") ?? configuredAsk(gig, config, "year") : config.applicationTerms?.annualAsk,
    },
    recall: (question) =>
      recallAnswers(question, { db: opts.db })
        .filter((a: ApplicantAnswer) => a.savedBy === "owner" && (!isPostingCategory(a.category) || a.category === own))
        .map((a: ApplicantAnswer) => ({ topic: a.topic, question: a.question, answer: a.answer })),
    careerGraph: (question) =>
      careerGraphRequirements([question], { db: opts.db }).map(({ requirement, status, ownerAnswers }) => ({ requirement, status, ownerAnswers })),
  };
}

export class CompanyCapBlocked extends Error {
  constructor(readonly snapshot: ReturnType<typeof evaluateCompanyCap>) {
    super(snapshot.reason ?? "Company cap reached");
  }
}

export class ResearchGateBlocked extends Error {
  constructor(readonly gate: ResearchGateResult) {
    super(`Public research required before applying: ${gate.nextStep ?? gate.missing.join(", ")}`);
  }
}

type EnqueueOptions = DbOption & {
  now?: string;
  platform?: string;
  url?: string;
  config?: Pick<Config, "apply" | "researchGate">;
  allowDeferredOnCap?: boolean;
  /**
   * Refuse (ResearchGateBlocked) when the research gate is "required" and the
   * gig has no fresh dossier (PANT-2754). Set by an owner/agent enqueue; the
   * scan's own enqueue leaves it unset, as the loop researches before it opens the form.
   */
  requireResearch?: boolean;
};

/**
 * Puts a known gig on the apply queue. The platform comes from the gig's
 * URL; pay and "has a draft" set its place in the drain order. Enqueueing a
 * gig that is already queued for that platform changes nothing.
 */
export function enqueueGigForApply(
  gigKey: string,
  opts: EnqueueOptions = {},
): { item: StoredApplyQueueItem; created: boolean } {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => enqueueKnownGig(gigKey, { ...opts, db }));
}

function enqueueKnownGig(gigKey: string, opts: EnqueueOptions) {
  const gig = getGig(gigKey, { db: opts.db });
  if (!gig) throw new Error(`apply queue: no gig with key "${gigKey}"`);
  const url = opts.url ?? applyTargetUrl(gig);
  const cap = evaluateCompanyCap(gig.company, opts.config ?? {}, opts);
  if (!cap.allowed && !opts.allowDeferredOnCap) throw new CompanyCapBlocked(cap);
  if (opts.requireResearch) {
    const research = checkApplicationResearchGate(gigKey, opts.config, opts);
    if (!research.allowed) throw new ResearchGateBlocked(research);
  }
  const result = enqueueApplication(
    {
      gigKey,
      platform: opts.platform ?? platformForUrl(url),
      url,
      company: gig.company ?? null,
      role: gig.title,
      payTop: effectiveAnnualPostedPay(gig),
      hasDraft: getDraft(gigKey, { db: opts.db }) !== undefined,
    },
    { db: opts.db, now: opts.now },
  );
  if (cap.nextAvailableAt) {
    if (cap.capReason && !cap.activeHold) {
      recordEmployerHold(opts.db ?? getDb(), cap.companyKey, gigKey, opts.now ?? new Date().toISOString(), "employer-cap", cap.capReason);
    }
    deferForCompany(result.item.id, cap.nextAvailableAt, opts);
    result.item = getApplyItem(result.item.id, opts)!;
  }
  return result;
}

/** Records a question from either runner in the owner's shared inbox. */
export function recordApplyQuestion(
  item: Pick<StoredApplyQueueItem, "gigKey" | "platform">,
  question: { label: string; kind: string; options?: string[]; exactAnswerLabel?: string },
  opts: DbOption & { now?: string } = {},
): void {
  raiseNeedsAnswer({
    question: question.exactAnswerLabel || question.label,
    kind: question.kind,
    options: question.options ?? null,
    gigKey: item.gigKey,
    platform: item.platform,
    scope: isPostingQuestion(question.kind, question.label) ? "posting" : "global",
  }, opts);
}

/** Runs one queued application for `platform`, or says why nothing ran. */
export async function runNextApplication(opts: ApplyLoopOptions): Promise<ApplyLoopStep> {
  const { platform, lane, db } = opts;
  const config = typeof opts.config === "function" ? opts.config() : opts.config;
  sweepResumeCopies({ db });
  if (config.autoFire?.killSwitch === true) {
    return { ran: false, reason: "kill-switch", detail: "kill switch enabled: nothing is claimed, opened or sent", availableAt: null };
  }

  registerBuiltinAtsDrivers();
  const next = nextApplyItem({ platform, lane, config, now: nowIso(opts) }, { db });
  if (!next.item) return { ran: false, reason: next.reason, detail: next.detail, availableAt: next.availableAt };
  const item = next.item;

  const driver = resolveAtsDriver(item.url);
  const attemptId = startApplyAttempt(
    { queueId: item.id, gigKey: item.gigKey, platform, driverId: driver?.id, lane, claimSeq: item.claimSeq },
    { db, now: nowIso(opts) },
  );

  let resumeTailoring: ResumeTailoringOutcome = {
    requested: tailorsResumePerApplication(config, opts.tailorResumePerApplication),
    tailoredResumeId: null,
    reason: null,
  };
  let upload: ResumeUpload | undefined;
  /** The page this run leaves open, if any. */
  let openPage: OpenPage | undefined;
  const finish = async (reported: ApplyResult, duplicateOf?: number | null): Promise<ApplyLoopStep> => {
    // The submit control was clicked and no confirmation was seen: the
    // application may or may not have gone through. Retrying could send it
    // twice, so the queue keeps it flagged for the owner to check.
    // A site limit also holds the rest of the platform's queue.
    const outcomeUnknown = reported.submitAttempted && reported.status !== "submitted";
    const flagged: ApplyResult = outcomeUnknown
      ? { ...reported, status: reported.status === "rate-limited" ? "rate-limited" : "needs-human", reasons: ["submit was clicked but no confirmation was seen: check the site before this is retried", ...reported.reasons] }
      : reported;
    // A page left open for a person still reads the file when it is sent by hand.
    if (openPage && (flagged.status === "filled" || flagged.status === "needs-human")) upload?.keepFor(openPage, item.id);
    else upload?.remove();
    // The form offered to sign in to the ATS to reuse a saved profile: say
    // so, and whether the accounts list has that account. Appended, so the
    // note (the first reason) stays the outcome.
    const note = flagged.reasons[0];
    const result: ApplyResult = flagged.profileReuse
      ? { ...flagged, reasons: [...flagged.reasons, profileReuseNotice(flagged.profileReuse, item.url, config.accounts)] }
      : flagged;
    if (outcomeUnknown) await raiseCheckIssue();
    const recorded = recordApplyResult(
      item.id,
      attemptId,
      {
        status: result.status,
        note,
        // The log requires some confirmation for a submitted row; a driver that saw the page change but read no text still counts.
        confirmation: result.confirmation ?? (result.status === "submitted" ? "submitted (the page showed no confirmation text)" : null),
        reasons: result.reasons,
        answersUsed: result.answersUsed.map((a) => ({ label: a.label, source: a.source })),
        resumeUsed: result.resumeUsed ?? null,
        duplicateOf,
        outcomeUnknown,
        policyRetryAt: result.status === "blocked" ? opts.policyRetryAt?.() : undefined,
      },
      { db, now: nowIso(opts), config },
    );
    return { ran: true, item: recorded.item, attemptId, result, ignored: recorded.ignored, deferredUntil: recorded.deferredUntil, resumeTailoring };
  };
  const raiseCheckIssue = (): Promise<unknown> =>
    raiseIssue(
      {
        severity: "warning",
        source: `apply:${item.gigKey}`,
        title: "Check whether this application was sent",
        message: `${item.role}${item.company ? ` at ${item.company}` : ""}: an attempt stopped after it may have sent the application. Check ${item.url}, then on the Apply page mark it sent or say it was not.`,
        notify: needsAnswerNotice(item.gigKey, applicationName(item), "It may or may not have been sent. Check on the site, then say which.", { db, stoppingNow: true }),
      },
      { db, now: nowIso(opts) },
    ).catch(() => undefined);
  const raiseNeedsYouIssue = (reason: string): Promise<unknown> =>
    raiseIssue(
      {
        severity: "warning",
        source: `apply:${item.gigKey}`,
        title: "Application needs you",
        message: `${item.role}${item.company ? ` at ${item.company}` : ""}: ${reason}. Open ${item.url} to finish it.`,
        notify: needsAnswerNotice(item.gigKey, applicationName(item), "It stopped at a step only you can do.", { db, stoppingNow: true }),
      },
      { db, now: nowIso(opts) },
    ).catch(() => undefined);
  const stopped = (status: ApplyResult["status"], reason: string): ApplyResult => ({
    status,
    driverId: driver?.id,
    reasons: [reason],
    answersUsed: [],
    unanswered: [],
    consents: [],
    submitAttempted: false,
  });

  // An earlier attempt at this item died mid-run and may already have sent
  // it. Nothing here can tell from the form alone, so it is not opened
  // again: the owner checks the site and either records the application or
  // puts the item back in the queue.
  if (item.needsCheck) {
    await raiseCheckIssue();
    return finish(stopped("needs-human", "an earlier attempt was interrupted and may have sent this application: check the site before it is retried"));
  }

  // "manual" means gigradar does not apply for this gig at all: an
  // unattended fill that nobody is watching helps no one, so nothing opens.
  const found = getGig(item.gigKey, { db });
  if (!found) return finish(stopped("skipped", `no gig with key "${item.gigKey}"`));
  // A gig never scored is scored before it is judged (#749): a red word in its title counts here too.
  const gig = scoreUnscoredGig(found, config, { db });
  const hold = postingHold(gig, config, { db });
  if (hold) return finish(stopped("blocked", hold));
  if (privatePayPriority(gig, config) < 0) return finish(stopped("skipped", "posted pay is below your configured pay floor"));
  if (opts.policyRetryAt) {
    const decision = evaluateAutoFire(item.gigKey, config, { db, now: nowIso(opts), channel: "agent" });
    if (!decision.fired) return finish(stopped("blocked", decision.reasons.join("; ")));
  } else if (resolveSubmitMode(gig, config).mode === "manual") {
    return finish(stopped("blocked", 'submit policy is "manual" for this gig: gigradar does not apply for it'));
  }

  // PANT-2754: read the live listing and the employer's public pages before
  // opening the form. Under "required" a missing, stale or login-walled
  // dossier stops here; under "advisory" it is only noted.
  const research = await (opts.research ?? ensureApplicationResearch)(item.gigKey, config, { db, now: nowIso(opts) });
  if (!research.allowed) return finish(stopped("blocked", `research gate (required): ${research.nextStep ?? `missing ${research.missing.join(", ")}`}`));

  // LinkedIn Easy Apply can already contain a third-party application dialog
  // when the actuator opens the job view. Require an ATS match in that view.
  const discoverDriverOnPage = /^https?:\/\/(?:www\.)?linkedin\.com\/jobs\//i.test(item.url);
  if (!driver && !discoverDriverOnPage) return finish(stopped("skipped", "no apply driver recognises this URL"));

  // The resume for this role: the owner's pick for this gig, else the first
  // matching rule, else the default (resume-choice.ts). With resumes stored
  // but none chosen, nothing opens: a site would otherwise send whichever
  // file it used last. The driver then checks the review step shows it.
  // With per-application tailoring on and no pick for this gig, a resume
  // tailored to the listing goes first when it passes the grounding gate.
  const storedResumes = config.applyProfile?.resumes ?? [];
  const override = getResumeOverride(item.gigKey, { db });
  let tailored: { id: string; fileRef: string } | null = null;
  if (resumeTailoring.requested) {
    const outcome = override
      ? { file: null, recordId: null, reason: "you picked a resume for this gig" }
      : await tailoredResumeFor(item.gigKey, gig, config, opts);
    tailored = outcome.file;
    resumeTailoring = { requested: true, tailoredResumeId: outcome.recordId, reason: outcome.reason };
  }
  const resumeChoice = chooseResume(gig, config.applyProfile, override);
  const stored = storedResumes.find((record) => record.id === resumeChoice.resumeId);
  if (!tailored && stored) {
    const made = resumeUpload(stored);
    if ("problem" in made) {
      await raiseNeedsYouIssue(made.problem);
      return finish(stopped("needs-human", made.problem));
    }
    upload = made;
  }
  const resume = tailored ?? (stored && upload ? { id: stored.id, fileRef: upload.fileRef } : undefined);
  if (storedResumes.length > 0 && !resume) {
    await raiseIssue(
      {
        severity: "warning",
        source: `apply:${item.gigKey}`,
        title: "Application needs a resume choice",
        message: `${item.role}${item.company ? ` at ${item.company}` : ""}: ${resumeChoice.reason}`,
        notify: needsAnswerNotice(item.gigKey, applicationName(item), "Choose which resume to send with it.", { db, stoppingNow: true }),
      },
      { db, now: nowIso(opts) },
    ).catch(() => undefined);
    return finish(stopped("needs-human", `resume check failed: ${resumeChoice.reason}`));
  }
  const chosenEvidence = upload?.evidence ?? resolveResumeEvidence(resume?.id, config.applyProfile, { db });
  let duplicateQueueId: number | null = null;
  let actuator: FormActuator;
  try {
    actuator = await opts.openActuator(item);
  } catch (e) {
    return finish(stopped("failed", `could not open a browser for this item: ${e instanceof Error ? e.message : String(e)}`));
  }
  const usedTab = actuator.leavesOpen?.kind === "tab" ? actuator.leavesOpen.tabId : undefined;
  if (usedTab) sweepResumeCopies({ db, reusedTabId: usedTab });
  let handedOff = false;

  let result: ApplyResult;
  try {
    result = await runApplyItem(
    {
      gigKey: item.gigKey,
      url: item.url,
      company: item.company ?? undefined,
      role: item.role,
      ...(resume ? { resume } : {}),
    },
    {
      resolveDriver: resolveAtsDriver,
      asciiOnlyDomains: config.outbound?.asciiOnlyDomains,
      discoverDriverOnPage,
      actuator,
      knowledge: applyKnowledgeFromConfig(config, { db, gigKey: item.gigKey }),
      settle: opts.settle,
      ...(opts.handOff ? { handOff: async (_: unknown, verification: NonNullable<ApplyResult["humanVerification"]>, live: FormActuator) => (handedOff = (await opts.handOff!(item, verification, live)) === true) } : {}),
      findDuplicate: (_: unknown, landedUrl?: string) => {
        // The same job reached through another channel counts too: matched on the item's, the gig's and the landed URL's job identities (#367).
        const urls = [item.url, gig.url, landedUrl];
        const dup = findDuplicateApplication({ gigKey: item.gigKey, company: item.company, role: item.role, queueId: item.id, urls }, { db });
        if (!dup) return null;
        duplicateQueueId = dup.queueId;
        const when = dup.submittedAt ? ` on ${dup.submittedAt.slice(0, 10)}` : dup.inFlight ? " (in progress)" : "";
        return { reason: `already applied to "${dup.title}"${dup.company ? ` at ${dup.company}` : ""} through ${dup.channel}${when}` };
      },
      decideSubmit: () => {
        // Still ours? A lane that lost its lease must not send: the item
        // may already be in another lane's hands.
        if (!extendApplyLease(item.id, { lane, now: nowIso(opts), claimSeq: item.claimSeq }, { db })) {
          return { allowed: false, reasons: ["this lane no longer holds the item's lease"] };
        }
        // Read again at the moment of sending: the kill switch engaged while the form was being filled stops this send too.
        const current = typeof opts.config === "function" ? opts.config() : config;
        const decision = evaluateAutoFire(item.gigKey, current, { db, now: nowIso(opts), channel: "agent" });
        return { allowed: decision.fired, reasons: decision.reasons };
      },
      onNeedsAnswer: (question) => recordApplyQuestion(item, question, { db, now: nowIso(opts) }),
      onConsent: (consent) => {
        logConsent(
          { gigKey: item.gigKey, platform, consentText: consent.text, decision: consent.decision, source: consent.source },
          { db, now: nowIso(opts) },
        );
      },
    },
  );
  } catch (e) {
    // The engine reports failures as results; a throw here is unexpected, and
    // the page may have been touched. Recorded as a failed attempt rather
    // than left running.
    await actuator.close().catch(() => undefined);
    openPage = actuator.leavesOpen;
    // Where it stopped is unknown, so it is treated as possibly sent.
    return finish({ ...stopped("failed", `the apply run stopped unexpectedly: ${e instanceof Error ? e.message : String(e)}`), submitAttempted: true });
  }

  openPage = actuator.leavesOpen ?? (handedOff ? { kind: "page" } : undefined);

  if (result.status === "filled" && opts.policyRetryAt) {
    return finish({ ...result, status: "blocked" });
  }
  if (result.status === "submitted") {
    try {
      const coverLetter = result.answersUsed?.find(({ source }) => source.startsWith("cover-letter:"));
      const resumeUsed = result.resumeUsed ?? resume?.id ?? null;
      const evidence = resumeUsed === (resume?.id ?? null) ? chosenEvidence : resolveResumeEvidence(resumeUsed, config.applyProfile, { db });
      if (evidence.warning) result.reasons.push(evidence.warning);
      recordApplication(
        { gigKey: item.gigKey, channel: platform, resumeUsed,
          coverLetterUsed: coverLetter?.source.slice("cover-letter:".length), answersUsed: null, confirmation: result.confirmation ?? null, submittedAt: nowIso(opts), sentFrom: sentFromAddress(config, gig.sourceId),
          // The ATS job and the board listing, so a later check finds this application from either (#367).
          ...splitJobUrls(result.landedUrl, item.url, gig.url) },
        { db, allowInFlight: true, learnedFrom: "apply-engine", timeZone: config.profile?.timezone || "UTC",
          snapshot: buildApplicationSnapshot(gig, { resume: evidence.resume, now: nowIso(opts) }) },
      );
    } catch (e) {
      result.reasons.push(`submitted, but the application record could not be written: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (result.status === "needs-human" && result.humanVerification) {
    // A challenge is the person's to answer, before or after the submit
    // click: the item stays parked and the issue opens the co-pilot on it.
    await raiseHumanVerificationIssue(item, result.humanVerification, result.submitAttempted, { db, now: nowIso(opts) });
  } else if (result.status === "needs-human" && !result.submitAttempted) {
    await raiseNeedsYouIssue(result.reasons[0] ?? "human verification");
  }
  return finish(result, result.status === "duplicate" ? duplicateQueueId : undefined);
}

type ResumeUpload = ResumeCopy & { evidence: ResumeEvidence };

/**
 * A stored resume as the page uploads it (#689): a private, readable copy
 * of the encrypted file, hashed from the same bytes. The browser reads the
 * file only when the form is filled or sent, so replacing the stored resume
 * meanwhile must not change what goes out. Without a copy there is nothing
 * to upload: the encrypted file itself is never handed over.
 */
function resumeUpload(stored: ResumeRecord): ResumeUpload | { problem: string } {
  let file: ReturnType<typeof readResumeAttachment>;
  try {
    file = readResumeAttachment(stored);
  } catch {
    // The errors name paths, so they are not passed on.
    return { problem: "the stored resume could not be read, so nothing was opened or sent" };
  }
  try {
    return { ...writeResumeCopy(file), evidence: resumeEvidence(stored.id, file.data) };
  } catch {
    return { problem: "a readable copy of the resume could not be made, so nothing was opened or sent: check free space and access to the data folder" };
  }
}

/**
 * The tailored resume file to upload for this gig (PANT-2813), or why the
 * stored resume choice is used instead: the description is too short to
 * tailor to or names nothing the career graph backs (PANT-3062), or the
 * resume did not pass the grounding gate or the richness
 * gate (`sparse`, PANT-2816). The stored resume the rules choose gives each
 * employer's bullets first. A failure to tailor never stops the
 * application.
 */
async function tailoredResumeFor(gigKey: string, gig: Pick<Gig, "title" | "description">, config: Config, opts: ApplyLoopOptions): Promise<
  { file: { id: string; fileRef: string }; recordId: number; reason: null } | { file: null; recordId: null; reason: string }
> {
  const useStored = (reason: string) => ({ file: null, recordId: null, reason });
  const tailoring = config.applyProfile?.tailoring;
  if ((gig.description ?? "").trim().length < (tailoring?.minDescriptionChars ?? 200)) return useStored("the listing's description is too short to tailor to");
  try {
    const db = opts.db ?? getDb();
    // PANT-4258: once Sosia owns the career records the resume is built from Sosia's answer; if Sosia
    // does not answer, no resume is tailored (the error lands below) and the stored resume goes.
    const facts = await resumeCareerFacts(gig, config, { db });
    let record: TailoredResumeRecord;
    try {
      const thin = tailoringFallbackReason(gig, { db, facts });
      if (thin) return useStored(thin);
      const header = opts.resumeHeader ? opts.resumeHeader() : resumeHeaderFromConfig(readRawConfig());
      const baseResume = await loadBaseResume(gig, config.applyProfile);
      ({ record } = tailorResume(gigKey, { db, header, template: tailoring?.template, now: nowIso(opts), baseResume, facts }));
    } finally {
      facts?.db.close();
    }
    if (record.status !== "ready") return useStored(`tailored resume ${record.id} is ${record.status}`);
    const file = tailoredResumeFile(record.id, { db, ...(opts.tailoredResumeDir ? { dir: opts.tailoredResumeDir } : {}) });
    return { file, recordId: record.id, reason: null };
  } catch (e) {
    return useStored(`tailoring failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Title of the issue raised when an application stops on a challenge for a person. */
export const HUMAN_VERIFICATION_ISSUE_TITLE = "Application needs human verification";

const CHALLENGE_NAMES: Record<NonNullable<ApplyResult["humanVerification"]>["kind"], string> = {
  recaptcha: "a reCAPTCHA",
  hcaptcha: "an hCaptcha",
  cloudflare: "a Cloudflare check",
  "security-code": "an emailed security code",
  other: "a human verification step",
};

/** What an apply human-verification issue carries in its context, read by the co-pilot. */
export interface ApplyVerificationContext {
  applyQueueId: number;
  gigKey: string;
  blockedUrl: string;
  challengeKind: NonNullable<ApplyResult["humanVerification"]>["kind"];
}

function raiseHumanVerificationIssue(
  item: StoredApplyQueueItem,
  verification: NonNullable<ApplyResult["humanVerification"]>,
  submitAttempted: boolean,
  opts: DbOption & { now: string },
): Promise<unknown> {
  const context: ApplyVerificationContext = { applyQueueId: item.id, gigKey: item.gigKey, blockedUrl: item.url, challengeKind: verification.kind };
  const what = CHALLENGE_NAMES[verification.kind];
  const after = submitAttempted
    ? " It appeared after the form was submitted, so check on the site whether the application went through before it is retried."
    : "";
  return raiseIssue(
    {
      severity: "warning",
      source: `apply:${item.gigKey}`,
      title: HUMAN_VERIFICATION_ISSUE_TITLE,
      message: `${item.role}${item.company ? ` at ${item.company}` : ""}: the form stopped on ${what}. gigradar never answers one itself: open the browser to clear it, then finish here and the application goes back in the queue.${after}`,
      context: { ...context },
      notify: needsAnswerNotice(item.gigKey, applicationName(item), `The form stopped on ${what}, which only you can clear.`, { db: opts.db, stoppingNow: true }),
    },
    opts,
  ).catch(() => undefined);
}

/**
 * The owner cleared the challenge an application stopped on (in the
 * co-pilot, or by hand). The item goes back in the queue so the loop picks
 * it up again. Only an item parked as `needs-human` resumes this way; one
 * whose submit was already clicked (`needsCheck`) is not: it may have been
 * sent, so it waits for the owner to mark it sent or say it was not.
 */
export function resumeAfterHumanVerification(
  queueId: number,
  opts: DbOption & { now?: string } = {},
): { resumed: true; item: StoredApplyQueueItem } | { resumed: false; item: StoredApplyQueueItem; reason: string } {
  const item = getApplyItem(queueId, { db: opts.db });
  if (!item) throw new Error(`apply queue: no item with id ${queueId}`);
  if (item.state !== "parked" || item.lastStatus !== "needs-human") {
    return { resumed: false, item, reason: `the application is ${item.state}${item.lastStatus ? ` (${item.lastStatus})` : ""}, not waiting on a person` };
  }
  if (item.needsCheck) {
    return {
      resumed: false,
      item,
      reason: "the form may already have been sent: on the Apply page, mark it sent or put it back in the queue after checking the site",
    };
  }
  return { resumed: true, item: requeueApplyItem(queueId, { db: opts.db, now: opts.now }) };
}

/**
 * Runs queued applications for one platform until there is nothing more to
 * do right now: the queue is empty, the daily cap is reached, the platform
 * said to stop for the day, `maxSubmitted` applications were submitted, or
 * `max` items ran.
 */
export async function drainApplyQueue(
  opts: ApplyLoopOptions & { max?: number; maxSubmitted?: number; /** Called after each item, so a caller can report progress as it happens. */ onStep?(step: Extract<ApplyLoopStep, { ran: true }>): void },
): Promise<{ steps: Extract<ApplyLoopStep, { ran: true }>[]; stopped: { reason: string; detail: string; availableAt: string | null } }> {
  const steps: Extract<ApplyLoopStep, { ran: true }>[] = [];
  const max = opts.max ?? 50;
  const maxSubmitted = opts.maxSubmitted;
  if (maxSubmitted !== undefined && maxSubmitted <= 0) {
    return { steps, stopped: { reason: "slot-budget", detail: "slot submission budget is 0", availableAt: null } };
  }
  let submitted = 0;
  while (steps.length < max) {
    const step = await runNextApplication(opts);
    if (!step.ran) return { steps, stopped: { reason: step.reason, detail: step.detail, availableAt: step.availableAt } };
    steps.push(step);
    opts.onStep?.(step);
    if (step.result.status === "rate-limited") {
      return { steps, stopped: { reason: "rate-limited", detail: step.result.reasons[0] ?? "the platform said to stop for today", availableAt: step.deferredUntil } };
    }
    if (!step.ignored && step.result.status === "submitted") {
      submitted += 1;
      if (maxSubmitted !== undefined && submitted >= maxSubmitted) {
        return { steps, stopped: { reason: "slot-budget", detail: `submitted ${submitted} of ${maxSubmitted} slot budget`, availableAt: null } };
      }
    }
  }
  return { steps, stopped: { reason: "max", detail: `ran ${max} items`, availableAt: null } };
}

/**
 * The owner answers a needs-answer item. The answer is saved to answer
 * memory first (so it is never asked again), written back to the career
 * knowledge graph as owner-confirmed evidence on every node it names, or on
 * a domain node for an industry the question names that the graph lacked
 * (PANT-2012), the item is closed, and every application that was waiting
 * only on it goes back in the queue. The evidence carries the answer's
 * stance: only an answer affirming the experience counts as direct backing.
 */
export function answerNeeded(
  id: number,
  input: { answer: string; topic?: string; category?: string },
  opts: DbOption & { now?: string } = {},
): { item: StoredNeedsAnswer; saved: ApplicantAnswer; requeued: StoredApplyQueueItem[]; careerGraph: CareerIngestReport } {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const open = listNeedsAnswer({}, { db }).find((n) => n.id === id);
    if (!open) throw new Error(`needs-answer: no item with id ${id}`);
    if (open.status !== "open") throw new Error(`needs-answer: item ${id} is already ${open.status}`);
    let answer = input.answer.trim();
    if (!answer) throw new Error("needs-answer: the answer is empty");
    if (open.options && open.options.length > 0) {
      // A choice question takes one of its choices, spelled as the form spells it.
      const match = open.options.find((o) => o.trim().toLowerCase() === answer.toLowerCase());
      if (!match) throw new Error(`needs-answer: that answer is not one of the choices (${open.options.join(", ")})`);
      answer = match;
    }

    // An answer written for one posting stays with that posting: it is saved
    // under a topic and category of its own and never recalled for another.
    const postingGig = open.scope === "posting" ? open.gigs[0]?.gigKey : undefined;
    const category = postingGig !== undefined ? postingCategory(postingGig) : input.category;
    const existing = listApplicantAnswers({ db });
    // A topic may be reused only for the same question in the same scope: a
    // posting's answer never replaces another posting's or a standing one.
    const sameQuestion = (topic: string) => {
      const held = existing.find((a) => a.topic === topic);
      if (!held) return true;
      const sameScope = postingGig !== undefined ? held.category === category : !isPostingCategory(held.category);
      return sameScope && answerQuestionKey(held.question) === answerQuestionKey(open.question);
    };
    let topic: string;
    if (input.topic?.trim() && postingGig === undefined) {
      topic = normalizeTopic(input.topic);
      if (!sameQuestion(topic)) {
        throw new Error(`needs-answer: the topic "${topic}" already holds the answer to a different question; choose another topic`);
      }
    } else {
      // A saved answer is replaced only by a new answer to the same question:
      // two questions whose default topics collide get distinct topics.
      const base = normalizeTopic(postingGig !== undefined ? `${open.question} ${postingGig}` : open.question).slice(0, 120);
      topic = base;
      // ("v2", not "2": normalizeTopic() drops one-character tokens.)
      for (let n = 2; !sameQuestion(topic); n += 1) topic = `${base}-v${n}`;
    }

    const saved = rememberAnswer(
      { topic, question: open.question, answer, category, source: "owner (needs-answer inbox)", savedBy: "owner" },
      { db, now: opts.now },
    );
    // Written back as the owner's own answer, with its stance: only an answer
    // affirming the experience backs a node; a "no" or an answer framed around
    // related work leaves it cross_knowledge or unknown (PANT-2012).
    let careerGraph: CareerIngestReport;
    try {
      careerGraph = writeBackOwnerAnswer(saved, { db });
    } catch (error) {
      const refusal = readOnlyRefusal(error);
      if (!refusal) throw error;
      // All career writes are frozen, so the first attempted write failed.
      // Keep the owner's answer and resume waiting applications regardless.
      careerGraph = { nodes: 0, edges: 0, evidence: 0, failures: [{ source: `answer:${saved.topic}`, reason: refusal.message }] };
    }
    const resolved = resolveNeedsAnswer(id, { answerTopic: saved.topic }, { db, now: opts.now });
    const requeued = requeueAnswered(id, { db, now: opts.now });
    return { item: resolved.item, saved, requeued, careerGraph };
  });
}

/**
 * The owner says this application went through (sent by hand in the open
 * page, or checked on the site after an attempt with an unknown outcome).
 * Recorded as an application and finished in the queue, so it is never
 * sent again.
 */
export function markApplicationSent(queueId: number, opts: DbOption & { now?: string } = {}): StoredApplyQueueItem {
  const item = getApplyItem(queueId, { db: opts.db });
  if (!item) throw new Error(`apply queue: no item with id ${queueId}`);
  if (item.state === "running") throw new Error("apply queue: this application is being worked on right now; try again when it has finished");
  const gig = getGig(item.gigKey, { db: opts.db });
  recordApplication(
    { gigKey: item.gigKey, channel: item.platform, resumeUsed: null, answersUsed: null, confirmation: "confirmed by the owner", submittedAt: opts.now,
      ...splitJobUrls(item.url, gig?.url) },
    { db: opts.db, allowInFlight: true },
  );
  return markApplyItemSent(queueId, { db: opts.db, now: opts.now });
}

/**
 * The owner puts a parked application back in the queue. For one flagged
 * "may have been sent", this is the owner saying it was not: the flag is
 * cleared and the form will be opened again.
 */
export function requeueApplication(queueId: number, opts: DbOption & { now?: string } = {}): StoredApplyQueueItem {
  return requeueApplyItem(queueId, { db: opts.db, now: opts.now, verifiedNotSent: true });
}

export interface ApplyPlatformOverview {
  platform: string;
  queued: number;
  running: number;
  parked: number;
  deferred: number;
  done: number;
  /** Effective automated applications allowed per day window (after reserve buffer), the lower of config and a learned limit (PANT-3121), or null for no day cap. */
  dailyCap: number | null;
  /** Configured hard daily cap before reserve buffer, or null for no cap. */
  hardDailyCap: number | null;
  /** Safety reserve slots kept back from `hardDailyCap`, or null for no cap. */
  reserveBuffer: number | null;
  /** Cap counting window (`rolling-24h` or `utc-day`), or null for no cap. */
  resetWindow: "rolling-24h" | "utc-day" | null;
  /** Configured daily apply runs for pacing. */
  runsPerDay: number;
  /** Current 1-based local daily slot index (`1..runsPerDay`). */
  slotIndex: number;
  /** Cumulative automated target through the current slot, or null for no cap. */
  cumulativeTarget: number | null;
  /** Recommended applications for the current slot (including unused carryover), or null for no cap. */
  slotBudget: number | null;
  /** Left under the effective daily cap right now, or null for no cap. */
  remainingToday: number | null;
  /** The platform told us to stop until this time, if it did. */
  holdUntil: string | null;
  /** #670: a browser run found the board signed out at this time and the owner was asked; null while signed in. */
  signedOutSince: string | null;
  reserveSlots: number | null;
  reserveObservedAt: string | null;
  /** PANT-3120: the newest browser-seen limits in force, as evidence. */
  limits: PlatformLimits;
  /**
   * PANT-3121: the budget the claim enforces: the lower of the owner's
   * setting and the newest valid day observation (source, and any learned
   * value above the owner's shown as `learnedHigherIgnored`), the week and
   * month windows, and `closedUntil` while an observed hit keeps the
   * platform closed. Null when nothing limits the platform.
   */
  effectiveLimit: EffectivePlatformLimit | null;
}

/**
 * One application waiting on the owner: a stuck episode from
 * listStuckApplications(), or a gig an open question is holding. `item` is
 * its parked queue row when there is one, so the dashboard can requeue it.
 */
export interface NeedsHumanItem {
  gigKey: string;
  platform: string;
  reason: StuckItem["reason"];
  /** The core's own words for the reason, never page text. */
  message: string;
  since: string;
  episodeStartedAt: string;
  discoveryBoard?: string;
  title: string;
  url: string | null;
  item: StoredApplyQueueItem | null;
}

/**
 * The direct and transferable experience the career graph holds on a
 * question's requirements. Empty (no key) when it holds none.
 */
function careerGraphContext(question: string, opts: DbOption) {
  const known = careerGraphRequirements([question], { db: opts.db }).filter(({ status }) => status !== "unknown");
  if (!known.length) return {};
  return {
    careerGraph: known.map(({ requirement, status, direct, crossKnowledge }) => ({
      requirement,
      status,
      direct: direct.map(({ name }) => name),
      crossKnowledge: crossKnowledge.map(({ from, rationale }) => ({ from, rationale })),
    })),
  };
}

/** Everything the dashboard and the MCP overview show: the queue by platform, what waits on the owner, and the tally. */
export function applyOverview(config: ApplyPolicyConfig & Partial<Pick<Config, "applyProfile">>, opts: DbOption & { now?: string; sinceIso?: string; timezone?: string } = {}) {
  const now = opts.now ?? new Date().toISOString();
  const queue = listApplyQueue({}, { db: opts.db });
  const platforms = new Map<string, ApplyPlatformOverview>();
  const signals = new Map(listApplyPlatformSignals(now, { db: opts.db }).map((signal) => [signal.platform, signal]));
  const limits = platformLimitsByPlatform({ db: opts.db, now });
  const signedOut = signedOutBoards({ db: opts.db, now });
  for (const platform of new Set([...queue.map((item) => item.platform), ...signals.keys(), ...limits.keys(), ...signedOut.keys()])) {
    const signal = signals.get(platform);
    const budget = computeSlotBudget({ platform, config, now, timezone: opts.timezone }, { db: opts.db });
    const effectiveLimit = effectivePlatformLimit(platform, config, { db: opts.db, now });
    platforms.set(platform, {
      platform,
      queued: 0,
      running: 0,
      parked: 0,
      deferred: 0,
      done: 0,
      dailyCap: effectiveLimit?.effectivePerDay ?? null,
      hardDailyCap: budget.hardDailyCap,
      reserveBuffer: budget.reserveBuffer,
      resetWindow: budget.resetWindow,
      runsPerDay: budget.runsPerDay,
      slotIndex: budget.slotIndex,
      cumulativeTarget: budget.cumulativeTarget,
      slotBudget: budget.slotBudget,
      remainingToday: remainingToday(platform, config, { db: opts.db, now }),
      holdUntil: getPlatformHold(platform, { db: opts.db, now }),
      signedOutSince: signedOut.get(platform)?.since ?? null,
      reserveSlots: signal?.reserveSlots ?? null,
      reserveObservedAt: signal?.observedAt ?? null,
      limits: limits.get(platform) ?? {},
      effectiveLimit,
    });
  }
  for (const item of queue) platforms.get(item.platform)![item.state] += 1;
  const parked = queue.filter((i) => i.state === "parked");
  const recorded = gigsWithRecordedApplication(parked.map((i) => i.gigKey), { db: opts.db });
  const queueByPosting = new Map(queue.map((item) => [`${item.gigKey}\u0000${item.platform}`, item]));
  const needsAnswer = listNeedsAnswer({ status: "open" }, { db: opts.db }).map((question) => ({
    ...question,
    // PANT-2012: what the career graph already holds on the question, so the owner can answer from it.
    ...careerGraphContext(question.question, opts),
    gigs: question.gigs.map((link) => {
      const posting = queueByPosting.get(`${link.gigKey}\u0000${link.platform}`);
      if (posting) return { ...link, url: posting.url, title: posting.role };
      const gig = getGig(link.gigKey, { db: opts.db });
      return { ...link, url: gig?.url ?? null, title: gig?.title ?? link.gigKey };
    }),
  }));
  // PANT-3136: the same source as the stuck detector, so the overview, Today
  // and the boards view count the same applications. An open question can
  // hold a gig the detector has no evidence for yet; it waits on the owner too.
  const stuck = listStuckApplications(now, config, { db: opts.db });
  const needsHuman = new Map<string, NeedsHumanItem>();
  const postingFor = (gigKey: string, platform: string) => {
    const posting = queueByPosting.get(`${gigKey}\u0000${platform}`) ?? queue.find((i) => i.gigKey === gigKey && i.state === "parked") ?? null;
    if (posting) return { title: posting.role, url: posting.url, item: posting.state === "parked" ? posting : null };
    const gig = getGig(gigKey, { db: opts.db });
    return { title: gig?.title ?? gigKey, url: gig?.url ?? null, item: null };
  };
  for (const episode of stuck) {
    needsHuman.set(episode.gigKey, {
      gigKey: episode.gigKey, platform: episode.platformId, reason: episode.reason, message: stuckMessage(episode.reason),
      since: episode.since, episodeStartedAt: episode.episodeStartedAt,
      ...(episode.discoveryBoard ? { discoveryBoard: episode.discoveryBoard } : {}),
      ...postingFor(episode.gigKey, episode.platformId),
    });
  }
  for (const question of needsAnswer) {
    for (const link of question.gigs) {
      if (needsHuman.has(link.gigKey)) continue;
      needsHuman.set(link.gigKey, {
        gigKey: link.gigKey, platform: link.platform, reason: "needs-answer", message: stuckMessage("needs-answer"),
        since: question.createdAt, episodeStartedAt: question.createdAt, ...postingFor(link.gigKey, link.platform),
      });
    }
  }
  return {
    companyHolds: activeCompanyHolds(opts),
    platforms: [...platforms.values()].sort((a, b) => a.platform.localeCompare(b.platform)),
    needsAnswer,
    /** Stuck applications right now: the count Today and the boards view show for the same moment. */
    stuckCount: stuck.length,
    /** Every stuck application plus every gig an open question holds, newest first. */
    needsHuman: [...needsHuman.values()].sort((a, b) => b.since.localeCompare(a.since)),
    // PANT-3180: a gig whose application is recorded is never waiting to be sent.
    awaitingSend: parked.filter((i) => i.lastStatus === "filled" && !recorded.has(i.gigKey)),
    // Everything else that is parked, so nothing waits unseen: failed items,
    // a duplicate waiting on its twin, and a parked item the stuck detector
    // holds no current evidence for.
    blocked: parked.filter((i) => i.lastStatus !== "filled" && !needsHuman.has(i.gigKey)),
    /** Whether each application is to go out with a resume tailored to its listing. */
    tailorResumePerApplication: tailorsResumePerApplication(config),
    /** Applications sent this UTC day, on any platform, however they were recorded. */
    submittedToday: submissionsOnDay(now, { db: opts.db }),
    tally: applyTally({ sinceIso: opts.sinceIso }, { db: opts.db }),
  };
}
