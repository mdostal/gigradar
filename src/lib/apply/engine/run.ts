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
//   values, and never anything from the browser session. Text that comes
//   off the page (form errors, the confirmation, exception messages) has
//   answer values, email addresses and phone numbers redacted first.
//
// The engine trusts nothing it did not read back: after every fill it
// re-reads the form and checks that each answered question holds its answer.
// That needs `actuator.html()` to show live form state (see
// playwright-actuator.ts) and the driver to report it as `currentValue`.
import { formProfile, verifyOutboundDraft } from "../../outbound/sanitize.js";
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
  asciiOnlyDomains?: string[];
  resolveDriver(url: string, html?: string): AtsDriver | undefined;
  /** Allow an already-rendered board dialog to identify its ATS from the initial HTML. */
  discoverDriverOnPage?: boolean;
  actuator: FormActuator;
  knowledge: ApplyKnowledge;
  /**
   * A prior application to the same job. Asked before anything is opened
   * (`landedUrl` undefined): when it returns one, nothing is opened. Asked
   * again with the URL the browser landed on when that differs from the
   * item's (a board out-link redirected to the employer's ATS): when it
   * returns one then, nothing is filled.
   */
  findDuplicate?(item: ApplyItem, landedUrl?: string): MaybePromise<{ reason: string } | null>;
  /** The owner's submit policy, asked once the form is filled and valid. The engine has no opinion of its own. */
  decideSubmit(item: ApplyItem): MaybePromise<SubmitDecision>;
  /** Called once per REQUIRED question with no saved answer. */
  onNeedsAnswer?(question: FormQuestion, item: ApplyItem): MaybePromise<void>;
  /** Called once per consent put on the form (given or declined). */
  onConsent?(consent: ConsentRecord, item: ApplyItem): MaybePromise<void>;
  onAttemptStart?(item: ApplyItem, driverId: string): MaybePromise<void>;
  /**
   * Called when the run stops on a human-verification challenge, with the
   * actuator still on the page as the engine left it (filled, where the
   * site kept the answers). Return true to take ownership of the actuator:
   * the engine then does not close it, and the caller hands the live page
   * to a person (and closes it when they are done). Return false, or leave
   * this unset, and the engine closes it as for any other outcome.
   * Nothing is performed on the page after a challenge is seen.
   */
  handOff?(item: ApplyItem, verification: NonNullable<ApplyResult["humanVerification"]>, actuator: FormActuator): MaybePromise<boolean>;
  /** Always called exactly once, whatever the outcome. If it throws, the result is still returned, with a reason saying so. */
  onAttemptEnd?(item: ApplyItem, result: ApplyResult): MaybePromise<void>;
  /**
   * How long to wait for the page to leave the form after the submit click:
   * the page is re-read up to `attempts` times, `delayMs` apart, while it
   * still shows the form with no errors. Defaults: 10 attempts, 1000 ms.
   */
  settle?: { attempts?: number; delayMs?: number; sleep?(ms: number): Promise<void> };
  /**
   * How long to wait for a form's upload widget to show a file as uploaded
   * (questions with `uploadState`), re-reading every `delayMs`. Uses
   * `settle.sleep`. Defaults: 60000 ms, 1000 ms. Past it the run stops as
   * needs-human instead of hanging.
   */
  uploadWait?: { timeoutMs?: number; delayMs?: number };
}

const OPTION_KINDS = new Set<FormQuestion["kind"]>(["select", "multiselect", "radio"]);
const TICK_KINDS = new Set<FormQuestion["kind"]>(["checkbox", "consent"]);
/** How many times the form may reveal new questions after a fill before the attempt is abandoned. */
const MAX_FILL_ROUNDS = 3;
const MAX_ADVANCES = 15;
/** How many recognised acknowledgement dialogs one fill round may accept. */
const MAX_ACKNOWLEDGEMENTS = 3;
const CONFIRMATION_MAX = 160;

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

/** Same letters and digits: a page may re-space or re-punctuate what was typed ("+1 555 0100" -> "+1 (555) 010-0"). */
function sameText(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return norm(a) === norm(b);
}

/** The questions as they go into a result: no page values. */
function withoutValues(questions: FormQuestion[]): FormQuestion[] {
  return questions.map(({ currentValue: _currentValue, shownFile: _shownFile, ...rest }) => rest);
}

const EMAIL = /[^\s@<>()"',;]+@[^\s@<>()"',;]+\.[a-z]{2,}/gi;
const PHONE = /\+?\(?\d[\d\s().-]{6,}\d/g;
const URL_IN_TEXT = /(https?:\/\/\S+)/;

/**
 * Makes text that came off the page (or out of an exception) safe to put in
 * a result: no answer value, nothing shaped like an email address, and
 * nothing shaped like a phone number outside a URL.
 */
function redact(text: string, answers: ResolvedAnswer[]): string {
  let out = text;
  for (const a of answers) {
    for (const v of [a.value, ...(a.values ?? [])]) {
      if (v.length >= 4) out = out.split(v).join("[redacted]");
    }
  }
  return out
    .replace(EMAIL, "[redacted email]")
    .split(URL_IN_TEXT)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(PHONE, "[redacted phone]")))
    .join("");
}

/** The first sentence of the confirmation the page showed: enough to prove it, not the whole page. */
function shortConfirmation(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const sentence = /^.*?[.!?](?=\s|$)/.exec(clean)?.[0] ?? clean;
  return sentence.length > CONFIRMATION_MAX ? `${sentence.slice(0, CONFIRMATION_MAX).trimEnd()}...` : sentence;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Maps a page that is not a fillable form to its result status. */
function nonFormOutcome(
  snapshot: FormSnapshot,
): { status: ApplyResultStatus; reasons: string[]; humanVerification?: NonNullable<ApplyResult["humanVerification"]> } | undefined {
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
      return {
        status: "needs-human",
        reasons: [`human verification required: ${what}`],
        humanVerification: hv ? { kind: hv.kind, ...(hv.detail ? { detail: hv.detail } : {}) } : { kind: "other" },
      };
    }
  }
}

/** The file name a fileRef uploads as: its last path segment. */
function fileName(fileRef: string): string {
  return fileRef.split(/[/\\]/).at(-1) ?? fileRef;
}

/** An uploaded file the page names, but not yet as the chosen one (a prefilled file still shown, or the upload held). */
function uploadNotShown(answer: ResolvedAnswer, after: FormSnapshot): boolean {
  if (answer.question.kind !== "file") return false;
  const now = after.questions.find((q) => q.id === answer.question.id);
  return now?.shownFile !== undefined && now.shownFile !== fileName(answer.value);
}

/**
 * Every answered question must hold its answer after the fill. An action
 * that did not throw proves nothing: React can ignore a value, a click can
 * miss, a masked input can reject what was typed.
 * (A file input's content is not readable from the page. An upload is checked
 * only when the driver reads the attached file's name; otherwise the form's
 * own errors cover a missing file.)
 */
function fillErrors(filled: ResolvedAnswer[], after: FormSnapshot): string[] {
  const errors: string[] = [];
  for (const answer of filled) {
    const { kind, label } = answer.question;
    if (kind === "file") {
      if (uploadNotShown(answer, after)) errors.push(`"${label}": the page does not show the uploaded file`);
      continue;
    }
    const now = after.questions.find((q) => q.id === answer.question.id);
    // A question the form removed after it was answered has nothing left to check.
    if (!now) continue;
    const shown = now.currentValue ?? "";
    if (TICK_KINDS.has(kind)) {
      if ((shown === "checked") !== (answer.value === "checked")) errors.push(`fill did not take: "${label}"`);
    } else if (shown.trim() === "") {
      errors.push(`fill did not take: "${label}"`);
    } else if (OPTION_KINDS.has(kind)) {
      if (!sameChoice(shown, answer.value)) errors.push(`"${label}": the selected value is not the saved answer`);
    } else if (
      answer.question.format?.digitsOnly || kind === "date" || kind === "month"
        ? shown !== answer.value
        : !sameText(shown, answer.value)
    ) {
      errors.push(`"${label}": the value held is not the saved answer`);
    }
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

  /** A page that is not a fillable form ends the run here; a challenge is recorded with its kind. */
  const stopOn = (outcome: NonNullable<ReturnType<typeof nonFormOutcome>>): ApplyResult => {
    if (outcome.humanVerification) result.humanVerification = outcome.humanVerification;
    return finish(outcome.status, outcome.reasons);
  };

  let opened = false;
  // Candidate values can appear in browser errors even if a fill fails.
  const answers: ResolvedAnswer[] = [];
  const fromPage = (text: string): string => redact(text, answers);

  const attempt = async (): Promise<ApplyResult> => {
    const duplicate = await deps.findDuplicate?.(item);
    if (duplicate) return finish("duplicate", [duplicate.reason]);

    let driver = deps.resolveDriver(item.url);
    const unsupported = () => finish("skipped", [`no ATS driver matches ${item.url}`]);
    if (!driver && !deps.discoverDriverOnPage) return unsupported();
    if (driver) {
      result.driverId = driver.id;
      await deps.onAttemptStart?.(item, driver.id);
    }

    opened = true;
    await deps.actuator.open(item.url);
    const initialHtml = await deps.actuator.html();
    const initialUrl = await deps.actuator.url();
    result.landedUrl = initialUrl;
    // A board out-link that redirected to the employer's ATS: ask again with the job it landed on, before anything is filled (#367).
    if (initialUrl && initialUrl !== item.url) {
      const landedDuplicate = await deps.findDuplicate?.(item, initialUrl);
      if (landedDuplicate) return finish("duplicate", [landedDuplicate.reason]);
    }
    if (!driver) {
      driver = deps.resolveDriver(initialUrl, initialHtml);
      if (!driver) return unsupported();
      result.driverId = driver.id;
      await deps.onAttemptStart?.(item, driver.id);
    }

    const selectedDriver = driver;
    const read = async (): Promise<FormSnapshot> => selectedDriver.snapshot(await deps.actuator.html(), await deps.actuator.url(), item.url);
    let form: FormSnapshot;
    if (selectedDriver.embeddedFormUrl) {
      const frameUrl = selectedDriver.embeddedFormUrl(initialHtml, initialUrl);
      if (frameUrl) {
        await deps.actuator.open(frameUrl);
        form = await read();
      } else {
        form = selectedDriver.snapshot(initialHtml, initialUrl, item.url);
      }
    } else {
      form = selectedDriver.snapshot(initialHtml, initialUrl, item.url);
    }
    // An offer to sign in to the ATS (MyGreenhouse) is reported whatever the page turns out to be.
    if (form.profileReuse) result.profileReuse = form.profileReuse;
    const notAForm = nonFormOutcome(form);
    if (notAForm) return stopOn(notAForm);
    if (form.state === "confirmation") return finish("failed", ["the page showed a confirmation before anything was submitted"]);

    const knowledge: ApplyKnowledge = item.resume
      ? { ...deps.knowledge, resumes: { ...deps.knowledge.resumes, resume: item.resume } }
      : deps.knowledge;

    const attempts = Math.max(1, deps.settle?.attempts ?? 10);
    const delayMs = deps.settle?.delayMs ?? 1000;
    const sleep = deps.settle?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

    const visitedSteps = new Set<string>();
    for (let advances = 0; ; advances++) {
      if (form.step !== undefined) visitedSteps.add(form.step);
      const fillFailure = await fillQuestions();
      if (fillFailure) return fillFailure;
      if (!form.advance) break;
      if (advances === MAX_ADVANCES) return finish("failed", ["too many form steps"]);

      const { selector } = form.advance;
      const previous = form;
      let clickError: string | undefined;
      try {
        await deps.actuator.perform({ type: "click", questionId: "", selector });
      } catch (err) {
        clickError = messageOf(err);
      }

      for (let i = 0; i < attempts; i++) {
        if (i > 0) await sleep(delayMs);
        try {
          form = await read();
        } catch {
          continue;
        }
        const outcome = nonFormOutcome(form);
        if (outcome) return stopOn(outcome);
        if (form.state !== "form") return finish("failed", ["the page left the form before anything was submitted"]);
        if (form.step !== previous.step || form.errors.length > 0 || clickError) break;
      }
      if (form.step === previous.step || (form.step !== undefined && visitedSteps.has(form.step)) || form.errors.length > 0 || clickError) {
        return finish("failed", [
          "the form step did not advance cleanly",
          ...form.errors.map(fromPage),
          ...(clickError ? [fromPage(clickError)] : []),
          ...form.questions.map((q) => `field on step: "${fromPage(q.label)}"`),
        ]);
      }
    }

    const reviewErrors = [...form.errors, ...(selectedDriver.reviewErrors?.(form, knowledge.resumes?.resume) ?? [])];
    if (reviewErrors.length > 0) return finish("failed", reviewErrors.map(fromPage));

    // Include the original posting, redirects and embedded forms. A later
    // step can change hosts. Never rewrite choice labels, files or consents.
    function destination(snapshot: FormSnapshot) {
      return formProfile(selectedDriver.id, [item.url, initialUrl, snapshot.url], deps.asciiOnlyDomains);
    }

    async function fillQuestions(): Promise<ApplyResult | undefined> {
      const appliedAnswers: ResolvedAnswer[] = [];
      // A recognised acknowledgement already open sits in front of every field.
      const blocked = await settleFill([]);
      if (blocked) return blocked;
      const behind = nonFormOutcome(form);
      if (behind) return stopOn(behind);
      // Fill in rounds: a form can reveal new (conditional) questions once earlier ones are answered.
      const seen = new Set<string>();
      for (let round = 0; ; round++) {
        const pending = form.questions.filter((q) => !seen.has(q.id));
        if (pending.length === 0) break;
        if (round === MAX_FILL_ROUNDS) return finish("failed", [`the form was still adding questions after ${MAX_FILL_ROUNDS} fill rounds`]);
        for (const q of pending) seen.add(q.id);

        const declines = pending.filter((q) => q.kind === "consent" && !q.required && selectedDriver.declineConsent?.(q));
        const resolution = resolveAnswers(pending.filter((q) => !declines.includes(q)), knowledge);
        for (const question of declines) {
          const source = `rule:${selectedDriver.id}:decline-optional-consent`;
          resolution.resolved.push({ question, value: "unchecked", source });
          resolution.consents.push({ questionId: question.id, text: question.label, decision: "declined", source });
        }
        const platform = destination(form);
        for (const answer of resolution.resolved) {
          if (answer.question.kind !== "textarea" && answer.question.kind !== "text") continue;
          const checked = verifyOutboundDraft({ body: answer.value, platform });
          if (checked.warnings.length) return finish("needs-human", checked.warnings);
          answer.value = checked.body;
        }
        answers.push(...resolution.resolved);
        result.unanswered.push(...withoutValues(resolution.unanswered));

        const blocking = resolution.unanswered.filter((q) => q.required);
        const missingAsk = blocking.find((q) => q.rateUnit);
        if (missingAsk) {
          return finish("needs-human", [`configure the ${missingAsk.rateUnit} application ask to answer "${missingAsk.label}"`]);
        }
        if (blocking.length > 0) {
          for (const question of withoutValues(blocking)) await deps.onNeedsAnswer?.(question, item);
          return finish(
            "needs-answer",
            blocking.map((q) => `required question has no saved answer: "${q.label}"`),
          );
        }

        const missed = new Set<string>();
        try {
          for (const action of selectedDriver.plan(form, resolution.resolved)) {
            if (await deps.actuator.perform(action) === false) missed.add(action.questionId);
          }
        } catch (err) {
          const afterError = await read().catch(() => undefined);
          if (afterError?.state === "rate-limited") return finish("rate-limited", ["the site is limiting applications"]);
          throw err;
        }
        const applied = resolution.resolved.filter((a) => !missed.has(a.question.id));
        const unmatched = withoutValues(resolution.resolved.filter((a) => missed.has(a.question.id)).map((a) => a.question));
        result.unanswered.push(...unmatched);
        appliedAnswers.push(...applied);
        result.answersUsed.push(...applied.map((a) => ({ questionId: a.question.id, label: a.question.label, source: a.source })));
        const resume = applied.find((a) => a.question.kind === "file" && a.source.startsWith("resume:"));
        if (resume) result.resumeUsed = resume.source.slice("resume:".length);

        form = await read();
        const unsettled = await settleFill(applied);
        if (unsettled) return unsettled;
        const afterFill = nonFormOutcome(form);
        if (afterFill) return stopOn(afterFill);
        if (form.state !== "form") return finish("failed", ["the page left the form before anything was submitted"]);
        const uploadStop = await awaitUploads(applied);
        if (uploadStop) return uploadStop;
        const requiredUnmatched = unmatched.filter((q) => q.required);
        if (requiredUnmatched.length > 0) {
          for (const question of requiredUnmatched) await deps.onNeedsAnswer?.(question, item);
          return finish("needs-answer", requiredUnmatched.map((q) => `no matching option for required question: "${q.label}"`));
        }
        const errors = [...form.errors.map(fromPage), ...fillErrors(appliedAnswers, form)];
        for (const consent of resolution.consents) {
          const current = form.questions.find((question) => question.id === consent.questionId);
          if (!current || (current.currentValue === "checked") !== (consent.decision === "given")) continue;
          result.consents.push(consent);
          await deps.onConsent?.(consent, item);
        }
        if (errors.length > 0) return finish("failed", [
          ...errors,
          ...(form.advance ? form.questions.map((q) => `field on step: "${fromPage(q.label)}"`) : []),
        ]);
      }
    }

    /**
     * After a fill: accept the acknowledgements the driver recognised (a
     * dialog that holds an upload), and give an upload the page names time
     * to show as the chosen file. Leaves `form` as the page now is; a page
     * that is not a form any more is the caller's to report.
     */
    async function settleFill(filled: ResolvedAnswer[]): Promise<ApplyResult | undefined> {
      let acknowledged = 0;
      for (let waited = 1; form.state === "form"; ) {
        const ack = form.acknowledgement;
        if (!ack) {
          if (waited >= attempts || !filled.some((answer) => uploadNotShown(answer, form))) return undefined;
          waited++;
          await sleep(delayMs);
          form = await read();
          continue;
        }
        if (acknowledged === MAX_ACKNOWLEDGEMENTS) return finish("failed", ["the page kept asking for an acknowledgement"]);
        acknowledged++;
        await deps.actuator.perform({ type: "click", questionId: "", selector: ack.selector });
        const consent: ConsentRecord = { questionId: "", text: ack.text, decision: "given", source: `rule:${selectedDriver.id}:standard-acknowledgement` };
        result.consents.push(consent);
        await deps.onConsent?.(consent, item);
        for (let i = 1; ; i++) {
          form = await read();
          if (form.acknowledgement?.selector !== ack.selector || i >= attempts) break;
          await sleep(delayMs);
        }
        if (form.acknowledgement?.selector === ack.selector) return finish("failed", ["the acknowledgement dialog did not close after it was accepted"]);
        waited = 1;
      }
      return undefined;
    }

    /**
     * A file put through a form's own upload widget is sent only once the
     * widget says it is uploaded. Re-reads until then; a widget that never
     * gets there stops the run as needs-human (an upload that hangs must not
     * hang the run), one that reports a failure stops it as failed.
     */
    async function awaitUploads(applied: ResolvedAnswer[]): Promise<ApplyResult | undefined> {
      const files = applied.filter((a) => a.question.kind === "file").map((a) => a.question.id);
      if (files.length === 0) return undefined;
      const timeoutMs = Math.max(0, deps.uploadWait?.timeoutMs ?? 60_000);
      const stepMs = Math.max(1, deps.uploadWait?.delayMs ?? 1000);
      const waiting = () => form.questions.filter((q) => files.includes(q.id) && q.uploadState !== undefined && q.uploadState !== "uploaded");
      for (let waited = 0; ; waited += stepMs) {
        const pending = waiting();
        const failed = pending.filter((q) => q.uploadState === "failed");
        if (failed.length > 0) {
          return finish("failed", [...failed.map((q) => `the upload for "${fromPage(q.label)}" failed`), ...form.errors.map(fromPage)]);
        }
        if (pending.length === 0) return undefined;
        if (waited >= timeoutMs) {
          return finish("needs-human", pending.map((q) => `the upload for "${fromPage(q.label)}" did not finish within ${Math.round(timeoutMs / 1000)}s`));
        }
        await sleep(stepMs);
        try {
          form = await read();
        } catch {
          continue;
        }
        const outcome = nonFormOutcome(form);
        if (outcome) return stopOn(outcome);
        if (form.state !== "form") return finish("failed", ["the page left the form before anything was submitted"]);
      }
    }

    const decision = await deps.decideSubmit(item);
    if (!decision.allowed) return finish("filled", decision.reasons);

    if (selectedDriver.reviewErrors) {
      const rechecked = await read();
      const outcome = nonFormOutcome(rechecked);
      if (outcome) return stopOn(outcome);
      if (rechecked.state !== "form" || rechecked.step !== form.step) {
        return finish("failed", ["the review step changed before submit"]);
      }
      const errors = [...rechecked.errors, ...selectedDriver.reviewErrors(rechecked, knowledge.resumes?.resume)];
      if (errors.length > 0) return finish("failed", errors.map(fromPage));
      form = rechecked;
    }
    for (const field of form.questions) {
      if (!field.currentValue || (field.kind !== "text" && field.kind !== "textarea")) continue;
      const checked = verifyOutboundDraft({ body: field.currentValue, platform: destination(form) });
      if (checked.warnings.length) return finish("needs-human", checked.warnings);
      if (checked.sanitizedChanges.length) return finish("needs-human", ["Review unnormalized form text before submission"]);
    }
    const submit = selectedDriver.submitAction(form);
    if (!submit) return finish("failed", ["no submit control found on the form"]);
    // Set before the click: a click that lands and then throws (a navigation
    // timeout, a detached element) may still have sent the form.
    result.submitAttempted = true;
    let submitError: string | undefined;
    try {
      await deps.actuator.perform(submit);
    } catch (err) {
      submitError = `the submit click failed, and the form may still have been sent: ${fromPage(messageOf(err))}`;
    }

    // The page may be mid-navigation: a read that throws, or a page the driver
    // cannot place yet, is retried until the page settles or the attempts run out.
    let after: FormSnapshot | undefined;
    let readError: string | undefined;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await sleep(delayMs);
      try {
        after = await read();
        readError = undefined;
        if (after.state !== "form" || after.errors.length > 0) break;
      } catch (err) {
        after = undefined;
        readError = messageOf(err);
      }
    }

    if (after?.state === "rate-limited") return finish("rate-limited", ["the site is limiting applications"]);
    if (submitError) return finish("failed", [submitError]);
    if (!after) return finish("failed", ["no confirmation observed after submit", `the page could not be read: ${fromPage(readError ?? "unknown error")}`]);
    if (after.state === "confirmation") {
      if (after.confirmationText) result.confirmation = fromPage(shortConfirmation(after.confirmationText));
      return finish("submitted", []);
    }
    const afterSubmit = nonFormOutcome(after);
    if (afterSubmit) return stopOn(afterSubmit);
    return finish("failed", ["no confirmation observed after submit", ...after.errors.map(fromPage)]);
  };

  let handedOff = false;
  try {
    await attempt();
    if (result.status === "needs-human" && result.humanVerification && deps.handOff) {
      try {
        handedOff = (await deps.handOff(item, result.humanVerification, deps.actuator)) === true;
      } catch (err) {
        result.reasons = [...result.reasons, `the page could not be handed to a person: ${fromPage(messageOf(err))}`];
      }
    }
  } catch (err) {
    finish("failed", [fromPage(messageOf(err))]);
  } finally {
    if (opened && !handedOff) {
      try {
        await deps.actuator.close();
      } catch {
        // The outcome is already decided; a failed close does not change it.
      }
    }
  }
  try {
    await deps.onAttemptEnd?.(item, result);
  } catch (err) {
    // The attempt happened whatever the log did: the caller still gets the result.
    result.reasons = [...result.reasons, `the result could not be logged: ${fromPage(messageOf(err))}`];
  }
  return result;
}
