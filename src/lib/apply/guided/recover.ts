// PANT-3920 (#722): after a failed submit, check that the resume, phone and
// answers are still on the form, plan the actions that put back what was
// lost, and say what failed. Pure: the snapshot and the answers used come
// in, the driver plans the restore; nothing touches a browser.
//
// The answers are the ones this run filled, held in memory by the caller.
// Nothing here stores them; the result carries labels, never values.

import type { AtsDriver, FillAction, FormQuestion, FormSnapshot, ResolvedAnswer } from "../engine/types.js";

export interface RecoveryCheck {
  /** Labels of fields the form no longer holds ("resume", "phone", or the question's label). */
  lost: string[];
  /** Fields whose state the page does not show, so they could not be checked. */
  unverified: string[];
  /** The driver's plan to put the lost fields back. Empty when nothing was lost. */
  restore: FillAction[];
  /** Lost fields the driver could not plan a restore for: the owner fills them. */
  manual: string[];
  /** Errors the page shows, redacted of the answers' values. */
  pageErrors: string[];
}

const norm = (value: string | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();

function baseName(fileRef: string): string {
  return fileRef.split(/[\\/]/).pop() ?? fileRef;
}

/** The plain name of a field: "resume" and "phone" are named as such; other questions by their label. */
export function fieldName(answer: ResolvedAnswer): string {
  if (answer.question.kind === "file" && (answer.source.startsWith("resume:") || /resume|cv/i.test(answer.question.label))) return "resume";
  if (answer.question.kind === "tel" || /\bphone\b/i.test(answer.question.label)) return "phone";
  return answer.question.label;
}

type Held = "held" | "lost" | "unknown";

function holds(question: FormQuestion | undefined, answer: ResolvedAnswer): Held {
  if (!question) return "lost";
  if (question.kind === "file") {
    if (question.uploadState === "empty" || question.uploadState === "failed") return "lost";
    if (question.shownFile !== undefined) {
      return norm(question.shownFile) === norm(baseName(answer.value)) ? "held" : "lost";
    }
    return question.uploadState === "uploaded" ? "held" : "unknown";
  }
  if (question.currentValue === undefined) return "unknown";
  if (question.kind === "checkbox" || question.kind === "consent") {
    return norm(question.currentValue) === norm(answer.value) ? "held" : "lost";
  }
  if (question.kind === "multiselect" && answer.values) {
    const shown = new Set(question.currentValue.split(";").map(norm));
    return answer.values.every(v => shown.has(norm(v))) ? "held" : "lost";
  }
  return norm(question.currentValue) === norm(answer.value) ? "held" : "lost";
}

function redact(text: string, answers: ResolvedAnswer[]): string {
  let out = text;
  for (const answer of answers) {
    for (const value of [answer.value, ...(answer.values ?? [])]) {
      if (value && value.length >= 3 && answer.question.kind !== "file") out = out.split(value).join("[answer]");
    }
  }
  return out
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[phone]");
}

/**
 * Compare what the form should hold with what the page shows after a failed
 * submit, and plan putting back what is gone.
 */
export function checkAfterFailedSubmit(
  driver: Pick<AtsDriver, "plan">,
  snapshot: FormSnapshot,
  answersUsed: ResolvedAnswer[],
): RecoveryCheck {
  const byId = new Map(snapshot.questions.map(q => [q.id, q]));
  const lost: string[] = [];
  const unverified: string[] = [];
  const toRestore: ResolvedAnswer[] = [];
  const manual: string[] = [];
  for (const answer of answersUsed) {
    const question = byId.get(answer.question.id);
    const state = holds(question, answer);
    const name = fieldName(answer);
    if (state === "unknown") unverified.push(name);
    if (state !== "lost") continue;
    lost.push(name);
    // A field gone from the page cannot be put back by the agent.
    if (question) toRestore.push({ ...answer, question });
    else manual.push(name);
  }
  let restore: FillAction[] = [];
  if (toRestore.length) {
    try {
      restore = driver.plan({ ...snapshot, questions: toRestore.map(a => a.question) }, toRestore);
    } catch {
      manual.push(...toRestore.map(fieldName));
    }
  }
  return {
    lost, unverified, restore, manual,
    pageErrors: snapshot.errors.map(e => redact(e, answersUsed).slice(0, 300)),
  };
}
