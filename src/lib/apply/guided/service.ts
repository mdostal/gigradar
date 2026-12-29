// PANT-3920 (#722): guided mode over the store. Builds the waiting
// applications from the stuck-application list, keeps the session in
// `guided_sessions`, and turns each outcome into the store's own record:
//
// - sent: recordApplication() with the site's evidence (channel "guided"),
//   which also closes the stuck episode as submitted. Never without evidence.
// - skipped / blocked: the stuck episode is abandoned with a reason, so it is
//   not brought up again (listStuckApplications leaves abandoned episodes out).
// - parked: the episode stays open; the owner comes back to it later.
//
// Whether the agent may press Submit itself stays the submit policy's call:
// the agent marking the submit step asks `checkSubmit` (the same engine as the
// MCP check_submit tool). When the policy says no, the owner presses Submit
// and marks the step; no mode is made unreachable.
import type { ApplyConfig, Gig } from "../../types.js";
import { getDb, withTransaction } from "../../store/db.js";
import { getGig, type DbOption } from "../../store/gigs.js";
import { recordApplication } from "../../store/applications.js";
import { loadGuidedState, saveGuidedState } from "../../store/guided.js";
import { transition } from "../../store/stuck-work.js";
import { listStuckApplications, type StuckItem } from "../stuck.js";
import { findExtraSteps } from "./extra-steps.js";
import {
  GuidedError, addWaiting, episodeKey, guidedView, markStep, reportSubmit, resolveCurrent, setTarget, startGuided,
  type GuidedApplication, type GuidedReason, type GuidedState, type GuidedView, type OutcomeRecord, type StepWho,
  type SubmitReport,
} from "./session.js";

export const GUIDED_CHANNEL = "guided";

export interface GuidedDescribe {
  /** The pay this application asks for, formatted for the panel. */
  payAsked?: (gig: Gig) => string | undefined;
  /** The resume attached to this application, with a link the owner can open. */
  resume?: (gig: Gig) => { id: string; label: string; link?: string } | undefined;
  /** Owner-only questions still open for this gig (labels). */
  questions?: (gigKey: string) => string[];
}

export interface GuidedOptions extends DbOption {
  now?: string;
  config?: { apply?: ApplyConfig };
  describe?: GuidedDescribe;
  /** The submit-policy check for the agent pressing Submit itself. */
  checkSubmit?: (gigKey: string) => { allowed: boolean; reasons: string[] };
  /** The revision the caller read; a stale one is refused. */
  revision?: number;
}

export interface GuidedResult {
  view: GuidedView;
  revision: number;
  /** Set when this call finished an application. */
  finished?: OutcomeRecord;
}

const iso = (opts: GuidedOptions) => opts.now ?? new Date().toISOString();

const ABOUT_VERB = /\b(is|are|builds?|helps?|provides?|makes?|offers?|develops?|creates?|powers?)\b/i;

/** One sentence of the posting on what the company does, when it says so. Third-party text. */
export function aboutCompany(company: string | undefined, description: string | undefined): string | undefined {
  if (!company?.trim() || !description) return undefined;
  const name = company.trim().toLowerCase();
  const sentences = description.replace(/<[^>]+>/g, " ").split(/(?<=[.!?])\s+|\n+/);
  const hit = sentences.find(s => s.toLowerCase().includes(name) && ABOUT_VERB.test(s) && s.length >= 20);
  return hit?.trim().slice(0, 240);
}

/** The guided application for one stuck item, from what the store knows. */
export function describeApplication(item: StuckItem, describe: GuidedDescribe = {}, opts: DbOption = {}): GuidedApplication {
  const gig = getGig(item.gigKey, opts);
  const resume = gig && describe.resume?.(gig);
  const payAsked = gig && describe.payAsked?.(gig);
  const about = aboutCompany(gig?.company, gig?.description);
  const questions = describe.questions?.(item.gigKey).filter(q => q.trim()) ?? [];
  const extraSteps = findExtraSteps(gig?.description ?? "");
  return {
    gigKey: item.gigKey,
    episodeId: item.episodeStartedAt,
    company: gig?.company?.trim() || "Unknown company",
    role: gig?.title?.trim() || "Unknown role",
    ...(about ? { about } : {}),
    ...(payAsked ? { payAsked } : {}),
    ...(resume ? { resume } : {}),
    ...(gig ? { postingUrl: gig.applyUrl ?? gig.url } : {}),
    reason: item.reason as GuidedReason,
    ...(questions.length ? { questions } : {}),
    ...(extraSteps.length ? { extraSteps } : {}),
  };
}

function result(state: GuidedState, finished?: OutcomeRecord): GuidedResult {
  return { view: guidedView(state), revision: state.revision, ...(finished ? { finished } : {}) };
}

function load(opts: GuidedOptions): GuidedState {
  const state = loadGuidedState(opts);
  if (!state) throw new GuidedError("No guided session. Start one first.");
  if (opts.revision !== undefined && opts.revision !== state.revision) {
    throw new GuidedError(`The guided session changed (now revision ${state.revision}). Read it again.`);
  }
  return state;
}

/**
 * Start guided mode, or pick it up again: applications waiting now are
 * added after the ones already in the session, oldest first.
 */
export function startGuidedSession(opts: GuidedOptions = {}): GuidedResult {
  const db = opts.db ?? getDb();
  const now = iso(opts);
  return withTransaction(db, () => {
    const items = listStuckApplications(now, opts.config ?? {}, { db })
      .sort((a, b) => a.since.localeCompare(b.since) || a.gigKey.localeCompare(b.gigKey));
    const apps = items.map(item => describeApplication(item, opts.describe, { db }));
    const before = loadGuidedState({ db });
    const next = before && before.current ? addWaiting(before, apps, now) : startFresh(before, apps, now);
    if (next !== before) saveGuidedState(next, before?.revision, { db, now });
    return result(next);
  });
}

function startFresh(before: GuidedState | undefined, apps: GuidedApplication[], now: string): GuidedState {
  if (!before) return startGuided(apps, now);
  // A finished session starts over, never re-offering what it sent, skipped
  // or blocked. A parked application is still waiting, so it comes back.
  const done = new Set(before.outcomes.filter(o => o.outcome !== "parked").map(episodeKey));
  const fresh = apps.filter(a => !done.has(episodeKey(a)));
  const started = startGuided(fresh, now);
  return fresh.length ? { ...started, revision: before.revision + 1 } : before;
}

/** The open application and its steps, for the panel and the voice. Read-only. */
export function getGuidedSession(opts: DbOption = {}): GuidedResult | null {
  const state = loadGuidedState(opts);
  return state ? result(state) : null;
}

function save(state: GuidedState, next: GuidedState, opts: GuidedOptions, finished?: OutcomeRecord): GuidedResult {
  if (next !== state) saveGuidedState(next, state.revision, { db: opts.db, now: iso(opts) });
  return result(next, finished);
}

/** Mark a step done. `by` is who did it; the agent pressing Submit asks the submit policy first. */
export function markGuidedStep(gigKey: string, stepId: string, by: StepWho, opts: GuidedOptions = {}): GuidedResult {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const state = load({ ...opts, db });
    const step = state.current?.app.gigKey === gigKey ? state.current.steps.find(s => s.id === stepId) : undefined;
    if (step?.kind === "submit" && by === "agent" && !step.done) {
      const verdict = opts.checkSubmit?.(gigKey);
      if (!verdict) throw new GuidedError("The agent sends only after asking the submit policy. Ask check_submit, or let the owner press Submit.");
      if (!verdict.allowed) {
        throw new GuidedError(`Your submit policy does not let the agent send this one (${verdict.reasons.slice(0, 3).join("; ") || "refused"}). Press Submit yourself, then mark the step done.`);
      }
    }
    return save(state, markStep(state, gigKey, stepId, by), { ...opts, db });
  });
}

/** Point the current step's highlight at a control. */
export function setGuidedTarget(gigKey: string, stepId: string, selector: string | null, opts: GuidedOptions = {}): GuidedResult {
  const db = opts.db ?? getDb();
  return withTransaction(db, () => {
    const state = load({ ...opts, db });
    return save(state, setTarget(state, gigKey, stepId, selector?.trim() ? selector.trim().slice(0, 500) : null), { ...opts, db });
  });
}

function abandon(record: OutcomeRecord, reason: string, opts: GuidedOptions & { db: NonNullable<DbOption["db"]> }) {
  const now = iso(opts);
  const item = listStuckApplications(now, opts.config ?? {}, { db: opts.db })
    .find(i => i.gigKey === record.gigKey && i.episodeStartedAt === record.episodeId);
  // Already closed elsewhere (sent through another channel, abandoned by the owner): nothing to do.
  if (!item) return;
  transition(item, { via: "set", state: "abandoned", reason: reason.slice(0, 300) }, { db: opts.db, now });
}

/**
 * What the site said after the submit. Sent evidence records the
 * application; a refused human check twice records it as blocked.
 */
export function reportGuidedSubmit(gigKey: string, report: SubmitReport, opts: GuidedOptions & { resumeUsed?: string | null } = {}): GuidedResult {
  const db = opts.db ?? getDb();
  const now = iso(opts);
  return withTransaction(db, () => {
    const state = load({ ...opts, db });
    const resume = state.current?.app.gigKey === gigKey ? state.current.app.resume : undefined;
    const postingUrl = state.current?.app.gigKey === gigKey ? state.current.app.postingUrl : undefined;
    const next = reportSubmit(state, gigKey, report, now);
    const finished = next.outcomes.length > state.outcomes.length ? next.outcomes[next.outcomes.length - 1] : undefined;
    if (finished?.outcome === "sent" && finished.evidence) {
      const evidence = finished.evidence;
      recordApplication({
        gigKey,
        channel: GUIDED_CHANNEL,
        resumeUsed: opts.resumeUsed !== undefined ? opts.resumeUsed : resume?.id ?? null,
        answersUsed: null,
        confirmation: evidence.kind === "success-page"
          ? `success page ${evidence.url}`.slice(0, 500)
          : `confirmation email ${evidence.messageId}`.slice(0, 500),
        submittedAt: now,
        ...(postingUrl && /^https?:\/\//.test(postingUrl) ? { atsUrl: postingUrl } : {}),
      }, { db, learnedFrom: "manual", allowInFlight: true });
    } else if (finished?.outcome === "blocked") {
      abandon(finished, "guided: " + (finished.reason ?? "blocked"), { ...opts, db });
    }
    return save(state, next, { ...opts, db }, finished);
  });
}

/** The owner skips or parks the open application. Skipped is not brought up again; parked stays open. */
export function finishGuidedApplication(gigKey: string, outcome: "skipped" | "parked", reason: string | undefined, opts: GuidedOptions = {}): GuidedResult {
  const db = opts.db ?? getDb();
  const now = iso(opts);
  return withTransaction(db, () => {
    const state = load({ ...opts, db });
    if (outcome === "skipped" && !reason?.trim()) throw new GuidedError("Say why it is skipped.");
    const next = resolveCurrent(state, gigKey, outcome, now, reason);
    const finished = next.outcomes[next.outcomes.length - 1]!;
    if (outcome === "skipped") abandon(finished, "guided: skipped: " + reason!.trim(), { ...opts, db });
    return save(state, next, { ...opts, db }, finished);
  });
}
