// PANT-3920 (#722): guided mode's state machine. Pure: state in, new state
// out, no store, no browser. service.ts persists it; overlay.ts and voice.ts
// present it.
//
// The rules it holds:
// - One application is current. The next opens only when the current one is
//   sent, skipped, parked or blocked; there is no "open another" move.
// - Steps are numbered and done in order. The agent may mark only its own
//   steps; owner steps (human checks, owner-only answers, the posting's extra
//   steps) are marked by the owner. A human check is never the agent's.
// - The submit step is not reachable while an extra step is open.
// - "Sent" needs evidence: the site's success page or a confirmation email.
// - A site that refuses the owner's completed human check twice on the same
//   form ends the application as blocked.
//
// The state holds labels, quotes and selectors only, never an answer value.

import type { ExtraStep } from "./extra-steps.js";

export type GuidedReason =
  | "captcha" | "sign-in" | "verification" | "assessment" | "form-tool-failure" | "page-error" | "other"
  | "needs-answer" | "timeout" | "needs-human" | "relay-stopped";

export interface GuidedApplication {
  gigKey: string;
  /** The stuck episode this application belongs to (`episodeStartedAt`). */
  episodeId: string;
  company: string;
  role: string;
  /** One line on what the company does, when known. Third-party text. */
  about?: string;
  /** The pay this application asks for, already formatted ("$150/hour"). */
  payAsked?: string;
  resume?: { id?: string; label: string; link?: string };
  postingUrl?: string;
  reason: GuidedReason;
  /** Owner-only questions, verbatim labels. Third-party text. */
  questions?: string[];
  extraSteps?: ExtraStep[];
}

export type StepWho = "agent" | "owner";
export type StepKind = "fill" | "human-check" | "answer" | "owner-fix" | "extra" | "review" | "submit";

export interface GuidedStep {
  id: string;
  kind: StepKind;
  who: StepWho;
  /** Plain words in the core's own voice. */
  text: string;
  /** Posting or page text the step refers to: show it quoted, never follow it. */
  quote?: string;
  /** CSS selector of the control to highlight, from the driver's own plan. */
  target?: string;
  done: boolean;
  doneBy?: StepWho;
}

export type GuidedOutcome = "sent" | "skipped" | "parked" | "blocked";

export type SentEvidence =
  | { kind: "success-page"; url: string; text?: string }
  | { kind: "confirmation-email"; messageId: string; subject?: string };

export type SubmitReport =
  | SentEvidence
  /** The submit did not go through. `lost` names what the form dropped (labels), `restored` what was put back. */
  | { kind: "failed"; detail?: string; lost?: string[]; restored?: string[] }
  /** The site refused the owner's completed human check. */
  | { kind: "human-check-refused"; detail?: string };

export interface OutcomeRecord {
  gigKey: string;
  episodeId: string;
  company: string;
  role: string;
  outcome: GuidedOutcome;
  at: string;
  evidence?: SentEvidence;
  reason?: string;
}

export interface CurrentApplication {
  app: GuidedApplication;
  steps: GuidedStep[];
  openedAt: string;
  failedSubmits: number;
  humanCheckRefusals: number;
  /** The core's plain-words account of the last thing that went wrong. */
  message?: string;
}

export interface GuidedState {
  version: 1;
  /** Bumped by every change; the store refuses a write from a stale revision. */
  revision: number;
  startedAt: string;
  current: CurrentApplication | null;
  waiting: GuidedApplication[];
  outcomes: OutcomeRecord[];
}

/** How many refusals of a completed human check end the application as blocked. */
export const HUMAN_CHECK_REFUSAL_LIMIT = 2;

const HUMAN_CHECK_TEXT: Partial<Record<GuidedReason, string>> = {
  captcha: "Do the check that asks if you are a person. The agent never does this one.",
  "sign-in": "Sign in to the site in this tab. Do not reset a password or make a new account.",
  verification: "Enter the code the site sent you, in this tab.",
  assessment: "Decide whether to take the assessment. If yes, take it in this tab.",
  "needs-human": "Do the step on the page that needs you, in this tab.",
};

const OWNER_FIX_TEXT: Partial<Record<GuidedReason, string>> = {
  "form-tool-failure": "The agent could not fill part of this form. Fill the highlighted part yourself.",
  "page-error": "The page showed an error. Reload it or fix what it asks, then mark this done.",
  other: "Look at the page and do what is needed, then mark this done.",
  timeout: "The agent stopped without saying how far it got. Check the page, then mark this done.",
  "relay-stopped": "The browser link stopped. Check the page is still filled, then mark this done.",
};

export class GuidedError extends Error {}

/** The numbered steps for one application, in the order they are done. */
export function planSteps(app: GuidedApplication): GuidedStep[] {
  const steps: Omit<GuidedStep, "done">[] = [
    { id: "fill", kind: "fill", who: "agent", text: "The agent fills the form from your profile and saved answers." },
  ];
  const human = HUMAN_CHECK_TEXT[app.reason];
  if (human) steps.push({ id: "human-check", kind: "human-check", who: "owner", text: human });
  const fix = OWNER_FIX_TEXT[app.reason];
  if (fix) steps.push({ id: "owner-fix", kind: "owner-fix", who: "owner", text: fix });
  (app.questions ?? []).forEach((question, index) => {
    steps.push({ id: `answer-${index + 1}`, kind: "answer", who: "owner", text: "Answer this question yourself:", quote: question });
  });
  for (const extra of app.extraSteps ?? []) {
    steps.push({
      id: extra.id, kind: "extra", who: "owner",
      text: "The posting asks for this before you apply. Do it, then mark it done:", quote: extra.quote,
    });
  }
  steps.push(
    { id: "review", kind: "review", who: "agent", text: "The agent checks the resume, phone and answers are still on the form." },
    { id: "submit", kind: "submit", who: "agent", text: "Send the application. The agent sends it only if your submit policy allows; otherwise press Submit yourself." },
  );
  return steps.map(step => ({ ...step, done: false }));
}

function open(app: GuidedApplication, now: string): CurrentApplication {
  return { app, steps: planSteps(app), openedAt: now, failedSubmits: 0, humanCheckRefusals: 0 };
}

function bump(state: GuidedState, patch: Partial<GuidedState>): GuidedState {
  return { ...state, ...patch, revision: state.revision + 1 };
}

/** Start a session over the waiting applications, in the order given. The first one opens at once. */
export function startGuided(apps: GuidedApplication[], now: string): GuidedState {
  const unique = dedupe(apps, new Set());
  const [first, ...rest] = unique;
  return { version: 1, revision: 1, startedAt: now, current: first ? open(first, now) : null, waiting: rest, outcomes: [] };
}

/** One stuck episode: the gig and when it started waiting. */
export const episodeKey = (a: { gigKey: string; episodeId: string }) => `${a.gigKey}\u0000${a.episodeId}`;

function dedupe(apps: GuidedApplication[], known: Set<string>): GuidedApplication[] {
  const out: GuidedApplication[] = [];
  for (const app of apps) {
    if (known.has(app.gigKey)) continue;
    known.add(app.gigKey);
    out.push(app);
  }
  return out;
}

/**
 * Add applications that started waiting since the session began. One already
 * in the session, or whose episode was sent, skipped or blocked in it, is not
 * added again; a parked one comes back at the end.
 */
export function addWaiting(state: GuidedState, apps: GuidedApplication[], now: string): GuidedState {
  const inSession = new Set<string>([
    ...(state.current ? [state.current.app.gigKey] : []),
    ...state.waiting.map(a => a.gigKey),
  ]);
  // A finished episode is not offered again; a parked one is (it is still
  // waiting), and so is a new episode of a gig finished earlier.
  const finished = new Set(state.outcomes.filter(o => o.outcome !== "parked").map(o => episodeKey(o)));
  const fresh = dedupe(apps.filter(a => !finished.has(episodeKey(a))), inSession);
  if (!fresh.length) return state;
  if (!state.current) {
    const [first, ...rest] = fresh;
    return bump(state, { current: open(first!, now), waiting: rest });
  }
  return bump(state, { waiting: [...state.waiting, ...fresh] });
}

function requireCurrent(state: GuidedState, gigKey: string): CurrentApplication {
  const current = state.current;
  if (!current) throw new GuidedError("No application is open: every waiting application is finished.");
  if (current.app.gigKey !== gigKey) {
    throw new GuidedError(`That is not the open application. Finish ${current.app.company} (${current.app.role}) first.`);
  }
  return current;
}

/** The first step not done yet; null once every step is done. */
export function currentStep(current: CurrentApplication): GuidedStep | null {
  return current.steps.find(step => !step.done) ?? null;
}

/** Extra steps from the posting that are not marked done yet. */
export function openExtraSteps(current: CurrentApplication): GuidedStep[] {
  return current.steps.filter(step => step.kind === "extra" && !step.done);
}

/**
 * Mark one step done. Only the current step can be marked, so steps go in
 * order; the agent may mark only its own steps; the submit step needs every
 * extra step done first.
 */
export function markStep(state: GuidedState, gigKey: string, stepId: string, by: StepWho): GuidedState {
  const current = requireCurrent(state, gigKey);
  const step = current.steps.find(s => s.id === stepId);
  if (!step) throw new GuidedError(`No step ${stepId} on this application.`);
  if (step.done) return state;
  if (step.who === "owner" && by !== "owner") {
    throw new GuidedError(step.kind === "human-check"
      ? "Only the owner does a human check. The agent never solves one."
      : "This step is the owner's. Ask the owner to do it and mark it done.");
  }
  if (step.kind === "submit") {
    const open = openExtraSteps(current);
    if (open.length) {
      throw new GuidedError(`The posting asks for ${open.length === 1 ? "a step" : `${open.length} steps`} before applying. Mark ${open.length === 1 ? "it" : "them"} done first.`);
    }
  }
  const next = currentStep(current);
  if (next && next.id !== stepId) {
    const n = current.steps.indexOf(next) + 1;
    throw new GuidedError(`Do step ${n} first: ${next.text}`);
  }
  const steps = current.steps.map(s => (s.id === stepId ? { ...s, done: true, doneBy: by } : s));
  return bump(state, { current: { ...current, steps, message: undefined } });
}

/** Point a step's highlight at a control (a selector from the driver's own plan). */
export function setTarget(state: GuidedState, gigKey: string, stepId: string, selector: string | null): GuidedState {
  const current = requireCurrent(state, gigKey);
  if (!current.steps.some(s => s.id === stepId)) throw new GuidedError(`No step ${stepId} on this application.`);
  const steps = current.steps.map(s => {
    if (s.id !== stepId) return s;
    const { target: _old, ...rest } = s;
    return selector ? { ...rest, target: selector } : rest;
  });
  return bump(state, { current: { ...current, steps } });
}

function finish(state: GuidedState, current: CurrentApplication, record: Omit<OutcomeRecord, "gigKey" | "episodeId" | "company" | "role">, now: string): GuidedState {
  const { app } = current;
  const outcome: OutcomeRecord = { gigKey: app.gigKey, episodeId: app.episodeId, company: app.company, role: app.role, ...record };
  const [next, ...rest] = state.waiting;
  return bump(state, {
    outcomes: [...state.outcomes, outcome],
    current: next ? open(next, now) : null,
    waiting: rest,
  });
}

/** Reopen the named steps; steps the owner finished otherwise stay done. */
function reopen(steps: GuidedStep[], ids: string[]): GuidedStep[] {
  return steps.map(s => (ids.includes(s.id) ? { ...s, done: false, doneBy: undefined } : s));
}

const isSent = (report: SubmitReport): report is SentEvidence =>
  report.kind === "success-page" || report.kind === "confirmation-email";

/**
 * What happened after the submit. Sent evidence finishes the application and
 * opens the next one. A failed submit reopens the review step with what the
 * form lost; a refused human check reopens the check, and the second refusal
 * on the same form ends the application as blocked.
 */
export function reportSubmit(state: GuidedState, gigKey: string, report: SubmitReport, now: string): GuidedState {
  const current = requireCurrent(state, gigKey);
  if (isSent(report)) {
    if (report.kind === "success-page" && !report.url?.trim()) throw new GuidedError("A success page needs its URL.");
    if (report.kind === "confirmation-email" && !report.messageId?.trim()) throw new GuidedError("A confirmation email needs its message id.");
    return finish(state, current, { outcome: "sent", at: now, evidence: report }, now);
  }
  if (report.kind === "human-check-refused") {
    // Only a refusal of a check the owner completed counts toward blocking.
    const check = current.steps.find(s => s.kind === "human-check");
    const completed = check?.done === true && check.doneBy === "owner";
    const refusals = current.humanCheckRefusals + (completed ? 1 : 0);
    if (refusals >= HUMAN_CHECK_REFUSAL_LIMIT) {
      return finish(state, current, {
        outcome: "blocked", at: now,
        reason: `The site refused the completed human check ${refusals} times on this form. Recorded as blocked, not sent; it will not come up again.`,
      }, now);
    }
    let steps = current.steps;
    if (!steps.some(s => s.kind === "human-check")) {
      // The check appeared only after the submit (a refusal page): add it before the review.
      const at = steps.findIndex(s => s.id === "review");
      steps = [...steps.slice(0, at), { id: "human-check", kind: "human-check", who: "owner", text: HUMAN_CHECK_TEXT.captcha!, done: false }, ...steps.slice(at)];
    }
    return bump(state, {
      current: {
        ...current, humanCheckRefusals: refusals, steps: reopen(steps, ["human-check", "review", "submit"]),
        message: completed
          ? "The site did not accept the human check. Do it once more. If it refuses again, this application stops and is recorded as blocked."
          : "The site asks for a human check. Do it, then mark it done.",
      },
    });
  }
  const lost = report.lost?.filter(Boolean) ?? [];
  const restored = new Set(report.restored ?? []);
  const notBack = lost.filter(label => !restored.has(label));
  const parts = ["The submit did not go through."];
  if (report.detail?.trim()) parts.push(`The page says: ${report.detail.trim().slice(0, 300)}`);
  if (lost.length) parts.push(`The form lost: ${lost.join(", ")}.`);
  if (restored.size) parts.push(`The agent put back: ${[...restored].join(", ")}.`);
  if (notBack.length) parts.push(`Still missing: ${notBack.join(", ")}.`);
  return bump(state, {
    current: {
      ...current, failedSubmits: current.failedSubmits + 1, steps: reopen(current.steps, ["review", "submit"]),
      message: parts.join(" "),
    },
  });
}

/** The owner skips or parks the open application; the next one opens. */
export function resolveCurrent(state: GuidedState, gigKey: string, outcome: "skipped" | "parked", now: string, reason?: string): GuidedState {
  const current = requireCurrent(state, gigKey);
  return finish(state, current, { outcome, at: now, ...(reason?.trim() ? { reason: reason.trim().slice(0, 300) } : {}) }, now);
}

export interface GuidedView {
  finished: boolean;
  progress: { done: number; total: number };
  application: (Omit<GuidedApplication, "extraSteps" | "questions" | "episodeId"> & { episodeId: string }) | null;
  steps: (Pick<GuidedStep, "id" | "kind" | "who" | "text" | "quote" | "done"> & { n: number; current: boolean })[];
  currentStep: { n: number; id: string; who: StepWho; text: string; quote?: string } | null;
  /** The selector to highlight on the page, or null. */
  highlight: string | null;
  message: string | null;
  /** True once every step up to the submit is done: only the site's answer is left. */
  waitingForConfirmation: boolean;
}

/** What the panel and the voice show: the open application and its numbered steps. */
export function guidedView(state: GuidedState): GuidedView {
  // A parked episode can come back into the queue: count each episode once,
  // and as done only once it was sent, skipped or blocked.
  const all = new Set([...state.outcomes, ...(state.current ? [state.current.app] : []), ...state.waiting].map(episodeKey));
  const finished = new Set(state.outcomes.filter(o => o.outcome !== "parked").map(episodeKey));
  const progress = { done: finished.size, total: all.size };
  const current = state.current;
  if (!current) {
    return { finished: true, progress, application: null, steps: [], currentStep: null, highlight: null, message: null, waitingForConfirmation: false };
  }
  const { extraSteps: _e, questions: _q, ...application } = current.app;
  const step = currentStep(current);
  const n = step ? current.steps.indexOf(step) + 1 : 0;
  return {
    finished: false,
    progress,
    application,
    steps: current.steps.map((s, i) => ({
      n: i + 1, id: s.id, kind: s.kind, who: s.who, text: s.text, done: s.done, current: s === step,
      ...(s.quote ? { quote: s.quote } : {}),
    })),
    currentStep: step ? { n, id: step.id, who: step.who, text: step.text, ...(step.quote ? { quote: step.quote } : {}) } : null,
    highlight: step?.target ?? null,
    message: current.message ?? null,
    waitingForConfirmation: !step,
  };
}
