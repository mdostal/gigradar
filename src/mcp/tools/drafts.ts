import { activeLease } from "../../lib/store/stuck-work.js";
import { startedWithoutOutcome, STARTED_WITHOUT_OUTCOME } from "../../lib/store/apply-started.js";
import { hasLiveReservation } from "../../lib/store/reservation-state.js";
import { platformForUrl } from "../../lib/apply/platform-url.js";
import { reservationPlan } from "../../lib/store/apply-reservations.js";
import { evaluateCompanyCap } from "../../lib/apply/company-caps.js";
import { postingHold } from "../../lib/forensics/screen.js";
import { evaluateScamAlertGate, getCounterpartyVerificationForGig } from "../../lib/forensics/counterparty-vet.js";
import type { MissingInfo, ScamAlertSummary } from "../../lib/types.js";
import { payMarkers } from "../../lib/matching/pay-unknown.js";
import { editedGrounding } from "../../lib/content/review.js";
// Draft and prep-packet tools (PANT-1556): stage a draft, edit it, approve
// or reject it, record that the human submitted it themselves, and the
// interview-prep packet reads/generation. Thin clients of the same src/lib
// calls the dashboard's Server Actions make (src/app/actions.ts).
//
// Submitting follows the owner's submit policy (Config.submitPolicy, see
// src/lib/apply/submit-policy.ts and the get/set_submit_policy tools):
// - set_draft_status "approved" submits right away when the gig's mode is
//   "on-approval" and its source has a SubmitAdapter;
// - submit_application submits one gig now through its SubmitAdapter;
// - check_submit asks the policy whether an agent that fills the form
//   itself (for a source with no SubmitAdapter) may send it;
// - mark_draft_submitted records a submission that already happened
//   outside gigradar (by the user, or by an agent after check_submit).
// The first three go through evaluateAutoFire(), so the kill switch, caps,
// dry run and the audit log apply to them. check_submit is a decision, not
// a lock: it reserves no slot under the cap and creates no gig, and an
// agent that applies by its own means is trusted to ask first and to stop
// on "not allowed".
// mark_draft_submitted and record_application record what already
// happened; they are not gated, because refusing to record a real
// submission would make the audit trail wrong.
//
// Config reads use readRawConfig() + ConfigSchema.safeParse(), never
// loadConfig(): drafting needs the profile and apply profile, not resolved
// source secrets. The LLM key comes from resolveLlmCredential() and is only
// ever handed to the src/lib generator, never returned.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { checkPriorApplication, describePriorApplication, type PriorApplication } from "../../lib/apply/application-check.js";
import { evaluateAutoFire, evaluateSubmitFit, type SubmitFit, type SubmitRoute } from "../../lib/apply/autofire.js";
import type { ResolvedJobUrl } from "../../lib/apply/job-url.js";
import { assessGig, assessedGig } from "../../lib/apply/assess.js";
import { resolveGigForApplicationUrls } from "../../lib/store/applications.js";
import { getDb, withRolledBackSavepoint } from "../../lib/store/db.js";
import { linkJobUrls } from "../../lib/store/job-links.js";
import { generatePrepPacket } from "../../lib/apply/prep.js";
import { loadRelationshipHistory } from "../../lib/people/index.js";
import { stageApplication } from "../../lib/apply/runner.js";
import { ensureApplicationResearch, researchPromptBlock } from "../../lib/research/public-info.js";
import { reviewDraft } from "../../lib/apply/review.js";
import { attemptSubmit, type SubmitOutcome } from "../../lib/apply/submit-runner.js";
import { resolveLlmCredential } from "../../lib/config/env-store.js";
import { checkApplication } from "../../lib/outbound/application.js";
import { outboundSettings } from "../../lib/outbound/settings.js";
import { readRawConfig } from "../../lib/config/save.js";
import { ConfigSchema } from "../../lib/config/schema.js";
import { raiseIssue } from "../../lib/notify/issues.js";
import { countRecentApplications } from "../../lib/store/applications.js";
import { getDraft, listAutoFireDecisions, listDrafts, markDraftSubmitted, saveDraft, setDraftStatus } from "../../lib/store/drafts.js";
import { ensureGig, getGig, updateGigPosting, withPosting, type GigPosting } from "../../lib/store/gigs.js";
import { getInterviewPrep, saveInterviewPrep } from "../../lib/store/prep.js";
import type { DraftStatus, StoredDraft, StoredGig } from "../../lib/store/types.js";
import type { Config, Gig, MatchResult, SubmitRefusal } from "../../lib/types.js";
import { getSubmitAdapter } from "../../lib/submit/adapter.js";
import { DEFAULT_LIST_LIMIT, DRAFT_KEY_DESCRIPTION, GIG_KEY_DESCRIPTION, READ_ONLY, WRITE, WRITE_OPEN_WORLD, listCursorSchema, listLimitSchema, notFound, ownerTimeZone, paginateList, runTool } from "../tool-kit.js";

/** Same wording as src/app/actions.ts's MISSING_API_KEY_ERROR, so the agent can relay the fix verbatim. */
export const MISSING_API_KEY_ERROR =
  'gigradar apply: no Anthropic API key is set. Enter one in the "Anthropic API key" field on /config, then try again.';

const DRAFT_STATUS_VALUES = ["draft", "approved", "rejected", "submitted", "submitting"] as const satisfies readonly DraftStatus[];

const draftKeySchema = z.string().min(1).describe(DRAFT_KEY_DESCRIPTION);
const resumeIdSchema = z
  .string()
  .optional()
  .describe("A stored resume id (from list_resumes) to ground this in. Omit to use the configured choice for drafts, or the first stored resume for interview prep.");

interface GigSummary {
  title: string;
  company?: string;
  url: string;
  sourceId: string;
  tier: StoredGig["tier"];
  status: StoredGig["status"];
}

function gigSummary(gigKey: string): GigSummary | null {
  const gig = getGig(gigKey);
  if (!gig) return null;
  return { title: gig.title, company: gig.company, url: gig.url, sourceId: gig.sourceId, tier: gig.tier, status: gig.status };
}

export type DraftView = StoredDraft & { gig: GigSummary | null };

function withGig(draft: StoredDraft): DraftView {
  return { ...draft, gig: gigSummary(draft.gigKey) };
}

function requireDraft(tool: string, key: string): StoredDraft {
  const draft = getDraft(key);
  if (!draft) throw notFound(tool, "draft", key);
  return draft;
}

function requireGig(tool: string, key: string): StoredGig {
  const gig = getGig(key);
  if (!gig) throw notFound(tool, "gig", key);
  return gig;
}

/** The dashboard's generate-draft/prep preamble: an LLM key, and a config that parses. */
export function draftingInputs(what: string): { credential: NonNullable<ReturnType<typeof resolveLlmCredential>>; config: Config } {
  const credential = resolveLlmCredential();
  if (!credential) throw new Error(MISSING_API_KEY_ERROR);
  const parsed = ConfigSchema.safeParse(readRawConfig());
  if (!parsed.success) {
    throw new Error(`gigradar config: your saved configuration is incomplete or invalid — check /config before generating ${what}.`);
  }
  return { credential, config: parsed.data as Config };
}

export function listDraftsView(status?: DraftStatus): DraftView[] {
  return listDrafts(status ? { status } : {}).map(withGig);
}

export function getDraftView(key: string): DraftView {
  return withGig(requireDraft("get_draft", key));
}

/** generateDraftAction()'s path: stageApplication() writes a fresh draft (status 'draft'). Red-tier gigs are refused by stageApplication() itself. */
export async function generateDraft(key: string, resumeId?: string): Promise<DraftView> {
  const gig = requireGig("generate_draft", key);
  const { credential, config } = draftingInputs("a draft");
  const matchResult: MatchResult = {
    gig,
    pass: true,
    reasons: [],
    score: 1,
    tier: gig.tier,
    matchedProfiles: gig.matchedProfileIds ?? [],
  };
  // PANT-2754: read the live listing and employer pages first when there is
  // no fresh research; stageApplication() puts what was found in the prompt.
  await ensureApplicationResearch(key, config);
  await stageApplication(matchResult, config, credential, {}, resumeId);
  return withGig(requireDraft("generate_draft", key));
}

/**
 * Edits a draft's cover text and/or answers (merged into the existing
 * answers; an answer set to "" is kept as an empty answer). Only allowed
 * while the draft is still a 'draft': saveDraft() resets the status to
 * 'draft', so editing an approved draft would silently un-approve it, and
 * a submitted draft's text is history.
 */
export function updateDraftContent(key: string, edits: { coverText?: string; answers?: Record<string, string> }): DraftView {
  const draft = requireDraft("update_draft_content", key);
  if (edits.coverText === undefined && edits.answers === undefined) {
    throw new Error("update_draft_content: pass coverText and/or answers to change");
  }
  if (draft.status !== "draft") {
    throw new Error(
      `update_draft_content: draft "${key}" is "${draft.status}"; only a draft in "draft" status can be edited (set_draft_status can't move it back — generate_draft makes a fresh one)`,
    );
  }
  const coverText = edits.coverText ?? draft.content.coverText;
  const answers = { ...draft.content.answers, ...(edits.answers ?? {}) };
  const changed = coverText !== draft.content.coverText || JSON.stringify(answers) !== JSON.stringify(draft.content.answers);
  saveDraft(key, checkApplication({
    ...draft.content,
    coverText,
    answers,
    ...(changed && draft.content.grounding ? { grounding: editedGrounding() } : {}),
  }, getGig(key), outboundSettings()));
  return withGig(requireDraft("update_draft_content", key));
}

/** The saved config, parsed. Raw read: the submit path needs the policy and apply profile, not resolved source secrets. */
function policyConfig(tool: string): Config {
  const parsed = ConfigSchema.safeParse(readRawConfig());
  if (!parsed.success) throw new Error(`${tool}: your saved configuration is incomplete or invalid — fix it (get_config) first.`);
  return parsed.data as Config;
}

export type ReviewedDraftView = DraftView & { submit?: SubmitOutcome };

/**
 * Approve or reject. Under the "on-approval" submit mode, approving a draft
 * whose source has a SubmitAdapter submits it right away and the outcome
 * comes back in `submit`. In every other case approving only records the
 * sign-off.
 */
export async function setDraftReview(key: string, status: "approved" | "rejected"): Promise<ReviewedDraftView> {
  requireDraft("set_draft_status", key);
  let submit: SubmitOutcome | undefined;
  try {
    submit = await reviewDraft(key, status);
  } catch (e) {
    throw new Error(`set_draft_status: ${e instanceof Error ? e.message : String(e)}`);
  }
  const view = withGig(requireDraft("set_draft_status", key));
  return submit ? { ...view, submit } : view;
}

/** Submits one gig's draft now through its source's SubmitAdapter, if the submit policy allows it. */
export async function submitApplication(key: string): Promise<{ outcome: SubmitOutcome; draft: DraftView }> {
  requireDraft("submit_application", key);
  const config = policyConfig("submit_application");
  if (!config.applyProfile) throw new Error("submit_application: no apply profile is saved; set one up before submitting.");
  const outcome = await attemptSubmit(key, config, config.applyProfile);
  return { outcome, draft: withGig(requireDraft("submit_application", key)) };
}

export interface CheckSubmitInput {
  /** A stored gig (the draft key). */
  key?: string;
  /** The job URL from any channel: a board listing or repost, an out-link, the employer ATS page. */
  url?: string;
  /** The employer, as the page shows it. */
  company?: string;
  /** The job title, as the page shows it. */
  title?: string;
  /** Other URLs of this same job that share no id with `url` (a recruiter's repost and the marketplace's own page); stored as aliases (#475). */
  aliasUrls?: string[];
  /**
   * How the application goes out (PANT-3141): `draft` sends a stored draft and
   * checks it; `browser` is a form the agent fills itself, with no draft check.
   * Omitted: `draft` when the gig has a stored draft, else `browser`.
   */
  route?: SubmitRoute;
  /**
   * What the live posting says (#657): pay, description, engagement type,
   * location. Saved on a stored gig, which is then ranked again; a transient
   * gig is judged with them. The decision is made on the updated gig.
   */
  posting?: GigPosting;
}

export interface SubmitPolicyVerdict {
  /** True when the owner's rules let this application be sent now: kill switch, mode, approval, graduation, caps, dry run, no earlier application, no blocking scam alert. */
  allowed: boolean;
  reasons: string[];
}

function advisoryPacing(config: Config, key: string, url: string) {
  const db = getDb();
  const plan = reservationPlan(config, db, new Date().toISOString());
  const queued = db.prepare("SELECT platform FROM apply_queue WHERE gig_key=? ORDER BY id DESC LIMIT 1").get(key);
  const platform = plan.live.get(key) ?? String(queued?.platform ?? platformForUrl(url));
  const remaining = plan.budget(platform);
  const hasLiveReservation = plan.live.has(key);
  const refusal = hasLiveReservation ? null : plan.refusal(key, remaining);
  return {
    target: { remaining: plan.summary?.remaining ?? null }, platform: { remaining },
    hasLiveReservation, workTogetherExempt: false, reasons: refusal ? [refusal.reason] : [],
  };
}

export interface CheckSubmitResult {
  workTogether?: ReturnType<typeof activeLease>;
  pacing: ReturnType<typeof advisoryPacing>;
  companyCap?: ReturnType<typeof evaluateCompanyCap>;
  /** policy.allowed && fit.allowed: the agent may send it now. */
  allowed: boolean;
  /** The owner's rules, apart from how well the gig fits (#475). */
  policy: SubmitPolicyVerdict;
  /** The gig and its draft: the tier and rate checks its mode applies, a sane unsent draft, a fresh listing (#475). */
  fit: SubmitFit;
  mode: string | null;
  /** The saved submitPolicy.dryRun, the value get_submit_policy shows, whatever the checks said. */
  dryRun: boolean;
  /** Every reason, policy first, then fit. */
  reasons: string[];
  /** One per refusal: the rule that refused and the config key that controls it (null for a fixed check). Empty when allowed. */
  refusals: SubmitRefusal[];
  /** The refusals that are not about missing information (#657): kill switch, caps, already applied, mode, a rejected draft, ... */
  blocking: SubmitRefusal[];
  /** Information the gig lacks (#657): no tier, no fit score, no draft, unknown pay; each with the owner's setting (block or allow) under submitPolicy.missingInfo. */
  missingInfo: MissingInfo[];
  /** The listing posts no pay figure (#657). Unknown, not low. */
  payUnknown?: true;
  /** A full-time role with unknown pay: a candidate to pitch as fractional. Only a flag; nothing is sent for it. */
  fractionalPitch?: true;
  /** True when posting details were given and changed the stored gig, which was then ranked again. For a gig held as a possible scam only engagement type and location are saved: its stored text and pay stay. */
  postingSaved?: boolean;
  /** The route judged: `draft` (a stored draft is sent) or `browser` (the agent fills the form). */
  route: SubmitRoute;
  hasSubmitAdapter: boolean;
  /** The gig checked: the one given or the one the URL names. Null when there is none, or the URL's job was judged as a transient gig (`assessment` set). */
  key: string | null;
  /** Set when the URL names no stored gig: how much of the job the transient gig's assessment saw ("title-only" without a description). */
  assessment?: "full" | "title-only";
  /** True when an earlier application to this job, or to the same employer and title within 90 days, was found. */
  alreadyApplied: boolean;
  priorApplications: PriorApplication[];
  /** What the URL resolved to: the employer ATS job, the board it came through. Null when no URL was given. */
  resolved: ResolvedJobUrl | null;
  /** Non-blocking advisory warnings (e.g. scam alert in warn mode). */
  warnings?: string[];
  /** Counterparty scam alert summary when flagged and not dismissed. */
  scamAlert?: ScamAlertSummary;
}

/**
 * Asks whether an agent that fills the application form itself may send
 * this one now: first whether it was already applied to (#367), through
 * any channel, then the submit policy. A URL from any channel is resolved
 * to the employer ATS job where the URL says it. A URL gigradar has no gig
 * for is judged as a transient gig (PANT-3102): assessGig() gives it a real
 * gate, tier and band, and the policy is asked inside a savepoint that is
 * rolled back, so no gig and no decision row is kept; record_application
 * inserts the gig once the application is sent. A stored gig's decision is
 * recorded in the audit log like every other evaluation. Nothing is
 * reserved: the application counts toward the daily cap once it is recorded
 * (mark_draft_submitted / record_application), so the agent must record it
 * right after sending and before checking the next.
 */
export function checkSubmit(input: CheckSubmitInput | string): CheckSubmitResult {
  const { key: givenKey, url, company, title, aliasUrls, route, posting } = typeof input === "string" ? { key: input } as CheckSubmitInput : input;
  if (!givenKey && !url) throw new Error("check_submit: give the gig key, or the job url you are about to apply on");
  const given = givenKey ? requireGig("check_submit", givenKey) : undefined;
  if (aliasUrls?.length) linkJobUrls([url ?? given?.url, ...aliasUrls]);
  const config = policyConfig("check_submit");
  const dryRun = config.submitPolicy?.dryRun === true;
  const check = checkPriorApplication({ gigKey: givenKey, url, company, title });
  let key = check.gigKey;
  const reasons = check.priorApplications.map(describePriorApplication);
  if (!key && check.resolved) {
    if (!check.title) {
      const missing = "gigradar has no gig for this URL: give the job title and company so it can judge the job, then ask again";
      const missingRefusal: SubmitRefusal = { rule: "gig", configKey: null, reason: missing };
      return {
        pacing: advisoryPacing(config, "", url!),
        allowed: false, mode: null, dryRun, hasSubmitAdapter: false, key: null,
        policy: { allowed: false, reasons: [...reasons, missing] },
        fit: { allowed: false, reasons: [missing], refusals: [missingRefusal], missingInfo: [] },
        reasons: [...reasons, missing],
        refusals: [...priorRefusals(reasons), missingRefusal],
        blocking: [...priorRefusals(reasons), missingRefusal],
        missingInfo: [],
        route: route ?? "browser",
        alreadyApplied: check.alreadyApplied, priorApplications: check.priorApplications, resolved: check.resolved,
      };
    }
    const r = check.resolved;
    const resolved = resolveGigForApplicationUrls({
      boardUrl: r.boardUrl,
      atsUrl: r.boardUrl === null ? r.url : r.ats?.url ?? null,
      title: check.title,
      company: check.company,
    }, { sources: config.sources });
    if ("transient" in resolved) {
      // Score before deciding: the posting the agent read is part of the job judged.
      // A job the scam screen holds as found keeps its text and pay, as a stored one does (#749).
      const read = posting ? withPosting(resolved.transient, heldPosting(resolved.transient, posting, config)) : resolved.transient;
      const assessment = assessGig(read, config);
      const transient = assessedGig(read, assessment);
      // The policy engine reads a stored gig and logs its decision: store the
      // transient gig, ask, and roll both back.
      return withRolledBackSavepoint(getDb(), () => {
        const { key: transientKey } = ensureGig(transient);
        return { ...judgeSubmit(requireGig("check_submit", transientKey), config, check, reasons, dryRun, route), key: null, assessment: assessment.assessment };
      });
    }
    key = resolved.key;
  }
  // Save what the live page says and rank the gig again before deciding (#657).
  // A gig never scored is scored now, from what is stored.
  const before = requireGig("check_submit", key!);
  const unscored = before.tier === undefined && before.matchScore === undefined;
  // The scam check judges the stored text and pay, so an agent's reading never replaces those of a job it holds.
  const details = posting ? heldPosting(before, posting, config) : undefined;
  const stored = details || unscored ? updateGigPosting(key!, details ?? {}, { config, rescore: unscored }) : before;
  const postingSaved = posting ? postingChanged(before, stored) : undefined;
  const judged = judgeSubmit(stored, config, check, reasons, dryRun, route);
  const verdict = postingSaved === undefined ? judged : { ...judged, postingSaved };
  const workTogether = activeLease(key!, new Date().toISOString());
  return workTogether ? { ...verdict, workTogether } : verdict;
}

/** The posting details that may be used for `gig`: all of them, or for a job the scam screen holds only engagement type and location. */
function heldPosting(gig: Gig, posting: GigPosting, config: Config): GigPosting {
  if (!postingHold(gig, config)) return posting;
  return { ...(posting.engagementType && { engagementType: posting.engagementType }), ...(posting.location && { location: posting.location }) };
}

function postingChanged(before: StoredGig, after: StoredGig): boolean {
  return JSON.stringify(before.rate ?? null) !== JSON.stringify(after.rate ?? null) || before.description !== after.description ||
    before.employmentType !== after.employmentType || before.location !== after.location;
}

function priorRefusals(reasons: string[]): SubmitRefusal[] {
  return reasons.map((reason) => ({ rule: "already-applied", configKey: null, reason }));
}

/** check_submit's verdict on one stored gig, after the earlier-application check. */
function judgeSubmit(
  gig: StoredGig,
  config: Config,
  check: ReturnType<typeof checkPriorApplication>,
  reasons: string[],
  dryRun: boolean,
  requestedRoute: SubmitRoute | undefined,
): CheckSubmitResult {
  // An agent with no stored draft is filling the form itself.
  const route = requestedRoute ?? (getDraft(gig.key) ? "draft" : "browser");
  const refusals = priorRefusals(reasons);
  const now = new Date().toISOString();
  const companyCap = evaluateCompanyCap(gig.company ?? check.company, config, { excludeGigKey: gig.key });
  const decision = evaluateAutoFire(gig.key, config, { channel: "agent", route });
  if (companyCap.reason && !decision.reasons.includes(companyCap.reason)) {
    reasons.push(companyCap.reason);
    refusals.push({ rule: "employer-cap", configKey: "apply.companyCaps", reason: companyCap.reason });
  }

  const verification = getCounterpartyVerificationForGig(gig);
  const scamGate = evaluateScamAlertGate(verification, config);
  const warnings: string[] = [];
  if (scamGate.blocked && scamGate.reason) {
    reasons.push(scamGate.reason);
    refusals.push({ rule: "scam-alert", configKey: "scamAlerts.mode", reason: scamGate.reason });
  } else if (scamGate.warning) {
    warnings.push(
      `Scam alert (${scamGate.warning.verdict}, score ${scamGate.warning.riskScore}): ${scamGate.warning.signals.map((s) => s.label).join("; ")}`,
    );
  }

  const db = getDb();
  if (check.priorApplications.every((p) => p.inFlight) && db.prepare("SELECT 1 FROM apply_queue WHERE gig_key = ? AND needs_check = 1").get(gig.key)) {
    // Refused already, as an application in flight. This says what to do about it.
    warnings.push(STARTED_WITHOUT_OUTCOME);
  } else if (startedWithoutOutcome(db, gig.key).size > 0 && !(decision.refusals ?? []).some((r) => r.rule === "started-no-outcome") &&
      !activeLease(gig.key, now) && !hasLiveReservation(db, gig.key, now)) {
    // Not refused: with no daily target, the caller may be the run that started it.
    warnings.push(`${STARTED_WITHOUT_OUTCOME}, unless this run started it`);
  }

  // Split the decision (#475): what failed on fit is named by evaluateSubmitFit() in the same words; everything else is policy.
  const fit = evaluateSubmitFit(gig.key, config, { route, channel: "agent" });
  const policyReasons = [...reasons, ...decision.reasons.filter((r) => !fit.reasons.includes(r))];
  // A decision stopped on fit alone never reached the dry-run step: say so, so policy does not read as clear to send.
  const dryRunNote = dryRun && !decision.dryRun ? "dry run: the submit policy sends nothing" : undefined;
  if (dryRunNote) policyReasons.push(dryRunNote);
  const policyAllowed = companyCap.allowed && !check.alreadyApplied && !scamGate.blocked && !dryRun &&
    (decision.fired || (decision.reasons.length > 0 && decision.reasons.every((r) => fit.reasons.includes(r))));
  const policy: SubmitPolicyVerdict = { allowed: policyAllowed, reasons: policyReasons };
  const allRefusals: SubmitRefusal[] = [
    ...refusals,
    ...(decision.refusals ?? []),
    ...(dryRunNote ? [{ rule: "dry-run" as const, configKey: "submitPolicy.dryRun", reason: dryRunNote }] : []),
  ];
  return {
    pacing: advisoryPacing(config, gig.key, gig.url),
    companyCap,
    allowed: companyCap.allowed && decision.fired && !check.alreadyApplied && !scamGate.blocked,
    policy,
    fit,
    mode: decision.mode ?? null,
    dryRun,
    reasons: [...reasons, ...decision.reasons],
    // A passing decision carries reasons ("all checks passed") but no refusals.
    refusals: allRefusals,
    // Missing information is named apart, from the fit half: it is found even when a blocking reason stopped the decision first.
    // One no setting can allow (configKey null: graduated with no tier, a draft a SubmitAdapter or on-approval needs) blocks (#749).
    blocking: allRefusals.filter((r) => !r.missing || r.configKey === null),
    missingInfo: fit.missingInfo,
    ...payMarkers(gig),
    route,
    hasSubmitAdapter: getSubmitAdapter(gig.sourceId) !== undefined,
    key: gig.key,
    alreadyApplied: check.alreadyApplied,
    priorApplications: check.priorApplications,
    resolved: check.resolved,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(scamGate.warning ? { scamAlert: scamGate.warning } : {}),
  };
}

/**
 * Records a submission made outside gigradar's own submit adapters (by the
 * user, or by an agent after check_submit). Marks the draft 'submitted' and the gig 'applied' atomically
 * via markDraftSubmitted(). Sends nothing anywhere.
 */
export async function recordDraftSubmitted(
  key: string,
  urls: { channel?: string; atsUrl?: string; boardUrl?: string } = {},
): Promise<DraftView> {
  const draft = requireDraft("mark_draft_submitted", key);
  if (draft.status === "submitting") {
    throw new Error(`mark_draft_submitted: draft "${key}" has an automated submission in flight; check /drafts before recording it`);
  }
  if (draft.status === "submitted") return withGig(draft);
  const now = new Date().toISOString();
  markDraftSubmitted(key, { ...urls, now, timeZone: ownerTimeZone() });

  // Concurrent advisory checks can both pass before either agent records a send.
  // Use the cap that authorized the send, even if the policy changed afterward.
  const allowed = listAutoFireDecisions(key).find((decision) => decision.allowed && decision.decidedAt <= now);
  const cap = allowed?.dailyCap;
  if (cap != null) {
    const count = countRecentApplications(new Date().toISOString(), { timeZone: ownerTimeZone() });
    if (count > cap) {
      await raiseIssue({
        severity: "warning",
        source: "submit-policy:daily-cap",
        title: "Application daily cap exceeded",
        message: `Recorded ${count} applications in 24 hours against an agent submission cap of ${cap}.`,
        context: { gigKey: key, cap, count },
      });
    }
  }
  return withGig(requireDraft("mark_draft_submitted", key));
}

export function getPrepPacket(key: string) {
  const prep = getInterviewPrep(key);
  if (!prep) throw notFound("get_prep_packet", "prep packet", key);
  return { ...prep, gig: gigSummary(key) };
}

/** runPrepPacketGeneration()'s path: generate, then persist with saveInterviewPrep(). */
export async function generatePrepPacketFor(key: string, resumeId?: string) {
  const gig = requireGig("generate_prep_packet", key);
  const { credential, config } = draftingInputs("a prep packet");
  // People and company memory (#301): load who we dealt with before generating.
  const relationshipHistory = await loadRelationshipHistory(key);
  // Public research on the listing and employer (PANT-2754), as untrusted data.
  await ensureApplicationResearch(key, config);
  const publicResearch = researchPromptBlock(key);
  const content = await generatePrepPacket(gig, config.profile, config.applyProfile, credential, resumeId, { relationshipHistory, publicResearch });
  saveInterviewPrep(key, content);
  return getPrepPacket(key);
}

export function registerDraftTools(server: McpServer): void {
  server.registerTool(
    "list_drafts",
    {
      title: "List drafts",
      description:
        `List application drafts (cover text, answers, status, timestamps), each with a short summary of its gig. Optionally filter by status. Returns { drafts, total, nextCursor } (up to ${DEFAULT_LIST_LIMIT} per page by default; pass cursor from nextCursor to page).`,
      inputSchema: {
        status: z.enum(DRAFT_STATUS_VALUES).optional().describe("Only drafts in this status. Omit for every draft."),
        limit: listLimitSchema,
        cursor: listCursorSchema,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      runTool(() => {
        const page = paginateList(listDraftsView(args.status), { limit: args.limit, cursor: args.cursor });
        return { drafts: page.items, total: page.total, nextCursor: page.nextCursor };
      }),
  );

  server.registerTool(
    "get_draft",
    {
      title: "Get draft",
      description: "Fetch one application draft by its gig key, with a short summary of the gig.",
      inputSchema: { key: draftKeySchema },
      annotations: READ_ONLY,
    },
    (args) => runTool(() => getDraftView(args.key)),
  );

  server.registerTool(
    "generate_draft",
    {
      title: "Generate draft",
      description:
        "Write a fresh application draft for a green or yellow gig with the configured LLM (replaces any existing draft for that gig, back in 'draft' status). Needs an Anthropic API key set in /config. Never submits anything.",
      inputSchema: { key: z.string().min(1).describe(GIG_KEY_DESCRIPTION), resumeId: resumeIdSchema },
      annotations: WRITE,
    },
    (args) => runTool(() => generateDraft(args.key, args.resumeId)),
  );

  server.registerTool(
    "update_draft_content",
    {
      title: "Edit draft",
      description:
        "Edit a draft's cover text and/or answers (answers merge into the existing ones by question). Only works while the draft is in 'draft' status. Never submits anything.",
      inputSchema: {
        key: draftKeySchema,
        coverText: z.string().optional().describe("The new cover text, replacing the old one. Omit to keep it."),
        answers: z.record(z.string(), z.string()).optional().describe("Question → answer pairs to set. Omit to keep the answers."),
      },
      annotations: WRITE,
    },
    (args) => runTool(() => updateDraftContent(args.key, { coverText: args.coverText, answers: args.answers })),
  );

  server.registerTool(
    "set_draft_status",
    {
      title: "Approve or reject draft",
      description:
        "Approve or reject a draft. If the submit policy for this gig is on-approval and its source has a submit adapter, approving submits the application right away and the result includes the outcome. Otherwise approving only records the sign-off.",
      inputSchema: {
        key: draftKeySchema,
        status: z.enum(["approved", "rejected"]).describe("approved or rejected."),
      },
      // Open world: under on-approval, approving sends a real application.
      annotations: WRITE_OPEN_WORLD,
    },
    (args) => runTool(() => setDraftReview(args.key, args.status)),
  );

  server.registerTool(
    "submit_application",
    {
      title: "Submit application",
      description:
        "Submit one gig's drafted application now through its source's submit adapter, if the submit policy allows it (get_submit_policy). Returns submitted, not-submitted with the reasons, or failed. Sends a real application.",
      inputSchema: { key: draftKeySchema },
      annotations: WRITE_OPEN_WORLD,
    },
    (args) => runTool(() => submitApplication(args.key)),
  );

  server.registerTool(
    "check_submit",
    {
      title: "Check submit policy for a gig",
      description:
        "Call before opening any application form you fill yourself. Pass the gig key, or the job URL from any channel (a LinkedIn post or repost, a Ladders/TalentHop/Jobgether listing, a board out-link, the employer's ATS page) with the title and company the page shows. Reports any earlier application to the same job (matched on the employer ATS job, the board listing or the stored gig, at any age), or to the same employer and title within 90 days, from every channel and imported history; then asks the submit policy. It creates nothing, no gig and no application. A URL gigradar has no gig for is judged as a transient gig (title required; key is null, and assessment says whether a description was there to judge or only the title), and nothing about it is kept; record_application stores the gig once you have applied. For a stored gig the decision goes to the submit audit log, and aliasUrls are stored as links. allowed is false when it was already applied to, and when an earlier run started it without an outcome (rule started-no-outcome): look for proof of a send first. The verdict comes in two halves: policy (the owner's rules: kill switch, mode, approval, caps, dry run, an earlier application) and fit (the tier and rate checks the mode applies, a sane draft, a fresh listing); allowed needs both. Pass route browser when you fill the form yourself with no stored draft: it skips the draft checks and judges only the form fill (fresh listing, no paywall, not already applied, employer cap, daily cap, kill switch, dry run, mode, fit); route draft also checks the stored draft. Omitted, the route is draft when a draft is stored, else browser. Every refusal is listed in refusals with the rule that refused and the config key that controls it (null for a fixed check). dryRun is the saved policy's dry run, as get_submit_policy shows it. Pass posting with what the live page says (pay, description, engagementType, location): on a stored gig it is saved and the gig is ranked again before the decision (pay learned this way clears the unknown-pay marker and goes through the pay check); a transient gig is judged with it. For a job the scam screen holds, its text and pay are neither saved nor used, only engagementType and location: a description that sets off the scam screen keeps a stored job held until the next scan refreshes its text. blocking lists the refusals that stop the send (kill switch, caps, already applied, mode, a rejected draft, and missing information no setting can allow); missingInfo lists what the gig lacks (no tier, no fit score, no draft, unknown pay) with the owner's setting for each under submitPolicy.missingInfo: block refuses, allow passes with a note in reasons. Graduated mode always needs a tier, so tier allow has no effect there. A missing draft can be allowed only for you filling the form yourself, never for a SubmitAdapter send. payUnknown marks a listing that posts no pay; fractionalPitch a full-time role with unknown pay (a flag only). If allowed, submit the form, then record it at once with record_application (or mark_draft_submitted for a staged draft), passing the ATS and board URLs. If not allowed, stop before the final submit.",
      inputSchema: {
        key: draftKeySchema.optional(),
        url: z.string().url().optional().describe("The job URL you are about to apply on, from any channel."),
        title: z.string().trim().min(1).max(300).optional().describe("The job title as the page shows it."),
        company: z.string().trim().min(1).max(200).optional().describe("The employer as the page shows it."),
        aliasUrls: z.array(z.string().url()).max(10).optional().describe("Other URLs of this same job that share no id with url, such as the marketplace's own page for a recruiter's LinkedIn repost. Stored as aliases, so a later check on any of them finds this application."),
        route: z.enum(["draft", "browser"]).optional().describe("draft: a stored draft is sent, so it is checked. browser: you fill the form yourself; no draft is needed. Defaults to draft when one is stored, else browser."),
        posting: z.object({
          pay: z.object({
            min: z.number().nonnegative().optional(),
            max: z.number().nonnegative().optional(),
            unit: z.enum(["hour", "month", "year"]),
          }).strict().refine((p) => p.min !== undefined || p.max !== undefined, "give min, max or both")
            .refine((p) => p.min === undefined || p.max === undefined || p.min <= p.max, "min must not be above max").optional()
            .describe("The pay the posting states. Leave it out when the page posts none."),
          description: z.string().trim().min(1).max(50_000).optional().describe("The job description text as the page shows it."),
          engagementType: z.enum(["contract", "fractional", "full-time"]).optional(),
          location: z.string().trim().min(1).max(200).optional(),
        }).strict().optional().describe("What the live posting says. Saved on the stored gig and scored before the decision."),
      },
      annotations: WRITE,
    },
    (args) => runTool(() => checkSubmit(args)),
  );

  server.registerTool(
    "mark_draft_submitted",
    {
      title: "Record a submission",
      description:
        "Record that this application was submitted outside gigradar's own submit adapters: by the user, or by you after check_submit allowed it. Call it right after a confirmed submit. Marks the draft 'submitted' and the gig 'applied'. It sends nothing itself.",
      inputSchema: {
        key: draftKeySchema,
        channel: z.string().trim().min(1).max(100).optional().describe("How it was sent: the ATS or board (greenhouse, lever, linkedin-easy-apply). Defaults to manual."),
        atsUrl: z.string().url().optional().describe("The employer ATS page the form was on, so a later check matches on it."),
        boardUrl: z.string().url().optional().describe("The board listing the job came through, when it was not the ATS itself."),
      },
      annotations: WRITE,
    },
    (args) => runTool(() => recordDraftSubmitted(args.key, { channel: args.channel, atsUrl: args.atsUrl, boardUrl: args.boardUrl })),
  );

  server.registerTool(
    "get_prep_packet",
    {
      title: "Get prep packet",
      description: "Fetch the stored interview-prep packet for a gig (talking points, likely questions, resume checks).",
      inputSchema: { key: z.string().min(1).describe(GIG_KEY_DESCRIPTION) },
      annotations: READ_ONLY,
    },
    (args) => runTool(() => getPrepPacket(args.key)),
  );

  server.registerTool(
    "generate_prep_packet",
    {
      title: "Generate prep packet",
      description:
        "Generate and store a fresh interview-prep packet for a gig with the configured LLM (replaces any stored one). Needs an Anthropic API key set in /config.",
      inputSchema: { key: z.string().min(1).describe(GIG_KEY_DESCRIPTION), resumeId: resumeIdSchema },
      annotations: WRITE,
    },
    (args) => runTool(() => generatePrepPacketFor(args.key, args.resumeId)),
  );
}
