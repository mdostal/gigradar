// The apply run loop (PANT-1839): one application, start to finish, through
// injected ports. This file imports no store and no browser: the caller
// supplies the driver lookup, the actuator, the applicant's knowledge, the
// duplicate check, the submit decision and the logging hooks.
//
// Two rules hold everywhere below:
// - "submitted" is ONLY an observed confirmation state after the submit
//   click. Anything else after a submit is "failed" or "needs-human" with
//   submitAttempted set, never an assumed success.
// - a result carries question labels and answer SOURCES, never the answer
//   values, and never anything from the browser session.
import { resolveAnswers, type ApplyKnowledge } from "./answers.js";
import type {
  ApplyResult,
  ApplyResultStatus,
  AtsDriver,
  ConsentRecord,
  FormActuator,
  FormQuestion,
  FormSnapshot,
  ResolvedAnswer,
} from "./types.js";

export interface ApplyItem {
  gigKey: string;
  url: string;
  company?: string;
  role?: string;
  /** The resume chosen for this role. Overrides `knowledge.resumes.resume`. */
  resume?: { id: string; fileRef: string };
}

export interface SubmitDecision {
  allowed: boolean;
  reasons: string[];
}

type MaybePromise<T> = T | Promise<T>;

export interface ApplyDeps {
  resolveDriver(url: string): AtsDriver | undefined;
  actuator: FormActuator;
  knowledge: ApplyKnowledge;
  /** A prior application to the same gig. When it returns one, nothing is opened. */
  findDuplicate?(item: ApplyItem): MaybePromise<{ reason: string } | null>;
  /** The owner's submit policy, asked once the form is filled and valid. The engine has no opinion of its own. */
  decideSubmit(item: ApplyItem): MaybePromise<SubmitDecision>;
  /** Called once per REQUIRED question with no saved answer. */
  onNeedsAnswer?(question: FormQuestion, item: ApplyItem): MaybePromise<void>;
  /** Called once per consent put on the form (given or declined). */
  onConsent?(consent: ConsentRecord, item: ApplyItem): MaybePromise<void>;
  onAttemptStart?(item: ApplyItem, driverId: string): MaybePromise<void>;
  /** Always called exactly once, whatever the outcome. */
  onAttemptEnd?(item: ApplyItem, result: ApplyResult): MaybePromise<void>;
  /**
   * How long to wait for the page to leave the form after the submit click:
   * the page is re-read up to `attempts` times, `delayMs` apart, while it
   * still shows the form with no errors. Defaults: 10 attempts, 1000 ms.
   */
  settle?: { attempts?: number; delayMs?: number; sleep?(ms: number): Promise<void> };
}

const OPTION_KINDS = new Set<FormQuestion["kind"]>(["select", "multiselect", "radio"]);

function sameChoice(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .split(";")
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p !== "")
      .sort()
      .join(";");
  return norm(a) === norm(b);
}

/** The questions as they go into a result: no page values. */
function withoutValues(questions: FormQuestion[]): FormQuestion[] {
  return questions.map(({ currentValue: _currentValue, ...rest }) => rest);
}

/** Removes any answer value from a message before it goes into a result. */
function redact(message: string, answers: ResolvedAnswer[]): string {
  let out = message;
  for (const a of answers) {
    for (const v of [a.value, ...(a.values ?? [])]) {
      if (v.length >= 4) out = out.split(v).join("[redacted]");
    }
  }
  return out;
}

/** Maps a page that is not a fillable form to its result status. */
function nonFormOutcome(snapshot: FormSnapshot): { status: ApplyResultStatus; reasons: string[] } | undefined {
  switch (snapshot.state) {
    case "form":
    case "confirmation":
      return undefined;
    case "closed":
      return { status: "closed", reasons: ["the posting is closed"] };
    case "already-applied":
      return { status: "duplicate", reasons: ["the site reports an application already exists"] };
    case "rate-limited":
      return { status: "rate-limited", reasons: ["the site is limiting applications"] };
    case "human-verification": {
      const hv = snapshot.humanVerification;
      const what = hv ? `${hv.kind}${hv.detail ? ` (${hv.detail})` : ""}` : "unknown";
      return { status: "needs-human", reasons: [`human verification required: ${what}`] };
    }
  }
}

/**
 * A choice the resolver could not check against rendered options must show
 * as selected after the fill; one it could check must not show as something
 * else.
 */
function choiceErrors(filled: ResolvedAnswer[], after: FormSnapshot): string[] {
  const errors: string[] = [];
  for (const answer of filled) {
    if (!OPTION_KINDS.has(answer.question.kind)) continue;
    const now = after.questions.find((q) => q.id === answer.question.id);
    const shown = now?.currentValue;
    if (shown === undefined || shown === "") {
      if (answer.question.options === undefined) errors.push(`"${answer.question.label}": no selected value observed after choosing an option`);
      continue;
    }
    if (!sameChoice(shown, answer.value)) errors.push(`"${answer.question.label}": the selected value is not the saved answer`);
  }
  return errors;
}

export async function runApplyItem(item: ApplyItem, deps: ApplyDeps): Promise<ApplyResult> {
  const result: ApplyResult = { status: "failed", reasons: [], answersUsed: [], unanswered: [], consents: [], submitAttempted: false };
  const finish = (status: ApplyResultStatus, reasons: string[]): ApplyResult => {
    result.status = status;
    result.reasons = reasons;
    return result;
  };

  let opened = false;
  let answers: ResolvedAnswer[] = [];

  const attempt = async (): Promise<ApplyResult> => {
    const duplicate = await deps.findDuplicate?.(item);
    if (duplicate) return finish("duplicate", [duplicate.reason]);

    const driver = deps.resolveDriver(item.url);
    if (!driver) return finish("skipped", [`no ATS driver matches ${item.url}`]);
    result.driverId = driver.id;
    await deps.onAttemptStart?.(item, driver.id);

    const read = async (): Promise<FormSnapshot> => driver.snapshot(await deps.actuator.html(), await deps.actuator.url());

    opened = true;
    await deps.actuator.open(item.url);
    const before = await read();
    const notAForm = nonFormOutcome(before);
    if (notAForm) return finish(notAForm.status, notAForm.reasons);
    if (before.state === "confirmation") return finish("failed", ["the page showed a confirmation before anything was submitted"]);

    const knowledge: ApplyKnowledge = item.resume
      ? { ...deps.knowledge, resumes: { ...deps.knowledge.resumes, resume: item.resume } }
      : deps.knowledge;
    const resolution = resolveAnswers(before.questions, knowledge);
    answers = resolution.resolved;
    result.unanswered = withoutValues(resolution.unanswered);

    const blocking = resolution.unanswered.filter((q) => q.required);
    if (blocking.length > 0) {
      for (const question of withoutValues(blocking)) await deps.onNeedsAnswer?.(question, item);
      return finish(
        "needs-answer",
        blocking.map((q) => `required question has no saved answer: "${q.label}"`),
      );
    }

    for (const action of driver.plan(before, answers)) await deps.actuator.perform(action);
    result.answersUsed = answers.map((a) => ({ questionId: a.question.id, label: a.question.label, source: a.source }));
    result.consents = resolution.consents;
    const resume = answers.find((a) => a.question.kind === "file" && a.source.startsWith("resume:"));
    if (resume) result.resumeUsed = resume.source.slice("resume:".length);
    for (const consent of resolution.consents) await deps.onConsent?.(consent, item);

    const filled = await read();
    const afterFill = nonFormOutcome(filled);
    if (afterFill) return finish(afterFill.status, afterFill.reasons);
    if (filled.state !== "form") return finish("failed", ["the page left the form before anything was submitted"]);
    const fillErrors = [...filled.errors, ...choiceErrors(answers, filled)];
    if (fillErrors.length > 0) return finish("failed", fillErrors);

    const decision = await deps.decideSubmit(item);
    if (!decision.allowed) return finish("filled", decision.reasons);

    const submit = driver.submitAction(filled);
    if (!submit) return finish("failed", ["no submit control found on the form"]);
    result.submitAttempted = true;
    await deps.actuator.perform(submit);

    const attempts = Math.max(1, deps.settle?.attempts ?? 10);
    const delayMs = deps.settle?.delayMs ?? 1000;
    const sleep = deps.settle?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let after = await read();
    for (let i = 1; i < attempts && after.state === "form" && after.errors.length === 0; i++) {
      await sleep(delayMs);
      after = await read();
    }

    if (after.state === "confirmation") {
      if (after.confirmationText) result.confirmation = after.confirmationText;
      return finish("submitted", []);
    }
    const afterSubmit = nonFormOutcome(after);
    if (afterSubmit) return finish(afterSubmit.status, afterSubmit.reasons);
    return finish("failed", ["no confirmation observed after submit", ...after.errors]);
  };

  try {
    await attempt();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    finish("failed", [redact(message, answers)]);
  } finally {
    if (opened) {
      try {
        await deps.actuator.close();
      } catch {
        // The outcome is already decided; a failed close does not change it.
      }
    }
  }
  await deps.onAttemptEnd?.(item, result);
  return result;
}
