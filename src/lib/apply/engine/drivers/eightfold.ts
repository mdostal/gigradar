// Eightfold careers driver (#543). Pure: it reads saved or live HTML with
// linkedom and returns data; it never touches a browser or the network.
//
// Large employers run their careers sites on Eightfold, on a tenant host
// (`<company>.eightfold.ai/careers`) or on their own domain. Two Eightfold
// traps this driver exists for:
// - the application opens with an OLD resume prefilled from an earlier
//   application. The resume field is therefore read back by the name of the
//   file the page shows, so the engine checks the chosen file replaced it
//   (and reviewErrors checks it again before submit). Nothing is sent while
//   the page still shows another file.
// - a new upload stays held until a candidate-privacy acknowledgement dialog
//   is accepted. That dialog is accepted only when its text is the standard
//   notice below; any other dialog in front of the form is a person's to
//   read (human-verification). The dialog does not render in a hidden tab:
//   the upload then stays held, the page keeps showing the old file, and the
//   run fails saying so instead of stalling.
//
// A page is a confirmation only when the form and every submit control are
// gone, no dialog asks for anything, and Eightfold's own confirmation
// message is visible.
//
// The selectors and the standard notice below mirror Eightfold's markup as
// hand-written fixtures record it. They still need one confirmation against
// a live page; until then an unrecognised notice stops the run for a person,
// which is the safe direction to be wrong in.
import { parseHTML } from "linkedom";
import type { AtsDriver, FormQuestion, FormSnapshot } from "../types.js";
import { byId, clean, detectChallenge, readLabel, visible } from "./form-dom.js";
import { planFormControls, readErrors, readQuestions } from "./greenhouse.js";

const DRIVER_ID = "eightfold";

const HOST = /^[a-z0-9-]+\.eightfold\.ai$/i;
const CAREERS_PATH = /^\/careers(?:\/|$)/i;
/** Eightfold's own asset hosts: how a careers site on an employer's domain is recognised. */
const ASSET_HOST = /^(?:[a-z0-9-]+\.)*(?:eightfold\.ai|vscdn\.net)$/i;

const SUBMIT_SELECTOR = 'button[type="submit"], input[type="submit"]';
const DIALOG_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"]';
const APPLY_TEXT = /^apply(\s+(now|for\s+this\s+(job|position)))?$/i;
const ACCEPT_TEXT = /^(accept|i accept|acknowledge|i acknowledge)$/i;
const RESUME_LABEL = /\b(resume|cv|curriculum vitae)\b/i;
const RESUME_NAME_SELECTOR = '[data-test-id="resume-file-name"], .resume-file-name';
const CONFIRMATION_TEXT = /\b(thank(s| you) for (applying|your application)|(your )?application (was |has been )?(successfully )?(submitted|received|sent))\b/i;
const ALREADY_APPLIED_TEXT = /\byou(('ve| have)| already) (already )?applied\b/i;
const CLOSED_TEXT = /\b(no longer (open|available|accepting applications)|(job|position) (is|has been) (closed|filled)|job (was )?not found)\b/i;
const RATE_LIMITED_TEXT = /\b(too many (requests|applications)|rate limit(ed)?|try again later)\b/i;
const CONFIRMATION_MAX = 200;
const DETAIL_MAX = 80;

/**
 * The standard candidate-privacy notice, as the dialog shows it (heading and
 * body, whitespace collapsed). Only the employer's name varies. Anything
 * else, however close, is a person's to read.
 */
const STANDARD_NOTICES: RegExp[] = [
  /^Candidate Privacy Notice [^.]{1,80} uses Eightfold AI to process the information you provide, including your resume, to evaluate your application and to match you with suitable roles\. Your information is handled as described in our Candidate Privacy Notice\. By selecting Accept, you acknowledge that you have read this notice\.$/,
];

function webUrl(url: string): URL | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isTenantUrl(url: string): boolean {
  const parsed = webUrl(url);
  return !!parsed && HOST.test(parsed.hostname) && CAREERS_PATH.test(parsed.pathname);
}

/** Eightfold serves its careers app's scripts and styles from its own hosts. */
function hasEightfoldAssets(document: Document): boolean {
  return Array.from(document.querySelectorAll("script[src], link[href]")).some((el) => {
    const ref = el.getAttribute("src") ?? el.getAttribute("href") ?? "";
    try {
      return ASSET_HOST.test(new URL(ref).hostname);
    } catch {
      return false;
    }
  });
}

/** The dialog's wording: its headings and body text, without its buttons. */
function dialogText(dialog: Element): string {
  return clean(visible(dialog, "h1, h2, h3, h4, p, li").map((el) => clean(el.textContent)).join(" "));
}

/**
 * A dialog in front of the page. The standard notice with one accept button
 * is an acknowledgement the engine may accept; any other is a person's.
 */
function readDialog(document: Document): Pick<FormSnapshot, "acknowledgement" | "humanVerification"> | undefined {
  const dialog = visible(document, DIALOG_SELECTOR)[0];
  if (!dialog) return undefined;
  const text = dialogText(dialog);
  const accept = visible(dialog, "button, [role=button]").filter((el) => ACCEPT_TEXT.test(clean(el.textContent)));
  const acceptId = accept.length === 1 ? accept[0]?.getAttribute("id") : undefined;
  if (acceptId && STANDARD_NOTICES.some((notice) => notice.test(text))) {
    return { acknowledgement: { selector: byId(acceptId), text } };
  }
  const heading = clean(visible(dialog, "h1, h2, h3, h4")[0]?.textContent).slice(0, DETAIL_MAX);
  return {
    humanVerification: {
      kind: "other",
      detail: `Eightfold dialog is not the standard candidate-privacy notice${heading ? `: "${heading}"` : ""}`,
    },
  };
}

/** The resume upload, read by this driver: the page shows which file is attached. */
function resumeQuestion(document: Document, form: Element): { question: FormQuestion; input: Element } | undefined {
  for (const input of Array.from(form.querySelectorAll('input[type="file"]'))) {
    if (input.hasAttribute("disabled")) continue;
    const id = input.getAttribute("id");
    const labelEl = id ? Array.from(form.querySelectorAll("label")).find((l) => l.getAttribute("for") === id) : undefined;
    const label = readLabel(labelEl);
    const text = label.text || clean(input.getAttribute("aria-label"));
    if (!RESUME_LABEL.test(text)) continue;
    if (!id) throw new Error(`${DRIVER_ID}: the resume upload has no id`);
    const section = input.closest("[data-test-id=resume-section], .resume-section") ?? input.parentElement ?? form;
    const shown = visible(section, RESUME_NAME_SELECTOR).map((el) => clean(el.textContent)).filter((name) => name !== "");
    if (shown.length > 1) throw new Error(`${DRIVER_ID}: the resume field shows ${shown.length} files`);
    return {
      input,
      question: {
        id: input.getAttribute("name") ?? id,
        label: text,
        kind: "file",
        required: label.required || input.hasAttribute("required") || input.getAttribute("aria-required") === "true",
        control: "native",
        selector: byId(id),
        // The attached file's name, "" when none: the engine checks an upload replaced it.
        shownFile: shown[0] ?? "",
      },
    };
  }
  return undefined;
}

function readForm(document: Document, form: Element): FormQuestion[] {
  const resume = resumeQuestion(document, form);
  const questions = readQuestions(document, form, DRIVER_ID, resume ? new Set([resume.input]) : undefined);
  if (!resume) return questions;
  // Back into page order: the engine fills top to bottom.
  const order = Array.from(form.querySelectorAll("input, textarea, select"));
  const at = (q: FormQuestion): number => {
    const el = q === resume.question ? resume.input : form.querySelector(q.selector);
    // A grouped question's selector is its container: place it by its first control.
    const control = el?.matches("input, textarea, select") ? el : el?.querySelector("input, textarea, select");
    return control ? order.indexOf(control) : order.length;
  };
  return [...questions, resume.question].sort((a, b) => at(a) - at(b));
}

function readConfirmation(document: Document): string | undefined {
  if (visible(document, `form, ${SUBMIT_SELECTOR}`).length > 0) return undefined;
  const text = visible(document, 'h1, h2, h3, [role="status"]')
    .map((el) => clean(el.textContent))
    .find((t) => CONFIRMATION_TEXT.test(t));
  return text?.slice(0, CONFIRMATION_MAX);
}

function snapshot(html: string, url: string): FormSnapshot {
  if (!webUrl(url)) throw new Error(`${DRIVER_ID}: not a web page: ${url}`);
  const { document } = parseHTML(html);
  const base = { driverId: DRIVER_ID, url, questions: [] as FormQuestion[], errors: [] as string[] };

  // Anything that needs a person comes first: it can sit on top of the form or a thank-you.
  const challenge = detectChallenge(document);
  if (challenge) return { ...base, state: "human-verification", humanVerification: challenge };
  const dialog = readDialog(document);
  if (dialog?.humanVerification) return { ...base, state: "human-verification", humanVerification: dialog.humanVerification };

  const form = visible(document, "form").find((f) => visible(f, SUBMIT_SELECTOR).length > 0);
  if (form) {
    const questions = readForm(document, form);
    const submit = visible(form, SUBMIT_SELECTOR)[0];
    const submitId = submit?.getAttribute("id");
    const formId = form.getAttribute("id");
    const submitSelector = submitId ? byId(submitId) : `${formId ? byId(formId) : "form"} :is(${SUBMIT_SELECTOR})`;
    return {
      ...base,
      state: "form",
      step: "application",
      questions,
      errors: readErrors(document, questions),
      ...(document.querySelectorAll(submitSelector).length === 1 ? { submit: { selector: submitSelector } } : {}),
      ...(dialog?.acknowledgement ? { acknowledgement: dialog.acknowledgement } : {}),
    };
  }
  // The standard notice with no form behind it is not a page this driver knows.
  if (dialog) throw new Error(`${DRIVER_ID}: a privacy notice with no application form behind it`);

  const confirmation = readConfirmation(document);
  if (confirmation !== undefined) return { ...base, state: "confirmation", confirmationText: confirmation };

  const bodyText = clean(document.body?.textContent ?? document.documentElement?.textContent);
  if (ALREADY_APPLIED_TEXT.test(bodyText)) return { ...base, state: "already-applied" };
  if (CLOSED_TEXT.test(bodyText)) return { ...base, state: "closed" };
  if (RATE_LIMITED_TEXT.test(bodyText)) return { ...base, state: "rate-limited" };

  // The posting: the form opens behind its Apply button.
  const apply = visible(document, "button, a, [role=button]").filter((el) => APPLY_TEXT.test(clean(el.textContent)));
  if (apply.length === 1) {
    const applyId = apply[0]?.getAttribute("id");
    if (!applyId) throw new Error(`${DRIVER_ID}: the posting's Apply button has no id`);
    return { ...base, state: "form", step: "posting", advance: { selector: byId(applyId) } };
  }
  throw new Error(`${DRIVER_ID}: no application form, confirmation or known notice found on the page`);
}

export const eightfoldDriver: AtsDriver = {
  id: DRIVER_ID,
  label: "Eightfold",
  /**
   * A tenant's careers site (`https://<company>.eightfold.ai/careers...`), or
   * an employer-domain careers page whose HTML loads Eightfold's app.
   */
  matches(url, html) {
    if (isTenantUrl(url)) return true;
    if (html === undefined || !webUrl(url)) return false;
    return hasEightfoldAssets(parseHTML(html).document);
  },
  snapshot,
  plan: planFormControls,
  reviewErrors(snap, resume) {
    const errors: string[] = [];
    if (!snap.submit) errors.push("Eightfold: the form shows no single submit control");
    if (snap.acknowledgement) errors.push("Eightfold: the privacy acknowledgement is still open");
    const field = snap.questions.find((q) => q.kind === "file" && q.control === "native" && RESUME_LABEL.test(q.label) && q.shownFile !== undefined);
    if (field) {
      const chosen = resume?.fileRef.split(/[/\\]/).at(-1);
      if (!chosen) {
        if (field.shownFile) errors.push("Eightfold: the page shows a prefilled resume and no resume was chosen to replace it");
      } else if (field.shownFile !== chosen) {
        errors.push("Eightfold: the page does not show the chosen resume (the replacement was not confirmed)");
      }
    }
    return errors;
  },
  submitAction(snap) {
    return snap.state === "form" && snap.step === "application" && snap.submit ? { type: "click", questionId: "", selector: snap.submit.selector } : null;
  },
};
