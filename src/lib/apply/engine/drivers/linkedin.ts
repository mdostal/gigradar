import { parseHTML } from "linkedom";
import type { AtsDriver, FormQuestion, FormSnapshot } from "../types.js";
import { detectChallenge, planFormControls, readQuestions, visible } from "./greenhouse.js";

const ID = "linkedin-easy-apply";
const DIALOG = ".jobs-easy-apply-modal:not(dialog), dialog[open], [role=dialog]:not(dialog)";
const RESUME_NAME = ".jobs-document-upload__title, .jobs-document-upload-redesign-card__file-name, .jobs-easy-apply-review__file-name";
const FOLLOW = /^follow (company\b|.+ to stay up to date\b)/i;
const DAILY_LIMIT = /(?:daily (?:application |easy apply )?limit|limit (?:for|of) (?:today|daily|easy apply)|(?:reached|exceeded).{0,80}(?:application|easy apply).{0,30}limit|too many applications today)/i;
const APPLIED = /^(?:applied(?:\s+(?:on\b|\d+\b|today\b|yesterday\b).*)?|you(?:'ve| have) already applied|application submitted)$/i;
const CLOSED = /\b(?:no longer accepting applications|this (?:job|posting) (?:is closed|is no longer available|has expired))\b/i;
const CONFIRMED = /^(?:your )?application (?:was |has been )?(?:sent|submitted)(?: to .+)?[.!]?$/i;
const NOTICE = '[role=alert], [role=status], .artdeco-inline-feedback, .artdeco-toast-item, .jobs-details-top-card__apply-error';
const JOB_STATUS = '.jobs-details-top-card__apply-error, .jobs-details-top-card__apply-status, .jobs-s-apply, .jobs-unified-top-card__job-insight, .job-details-jobs-unified-top-card__tertiary-description-container, [role=status], [role=alert], main h1, main h2';

function clean(text?: string | null): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

// Resolve unnamed buttons by their location only after identifying the button by its label.
function selectorFor(el: Element): string {
  if (el.id && !/[\x00-\x1f]/.test(el.id)) return `[id=${JSON.stringify(el.id)}]`;
  const parent = el.parentElement;
  if (!parent) return el.localName;
  return `${selectorFor(parent)} > ${el.localName}:nth-child(${Array.from(parent.children).indexOf(el) + 1})`;
}

function buttonLabel(button: Element): string {
  return clean(button.getAttribute("aria-label") || button.textContent);
}

function isFollow(question: FormQuestion): boolean {
  return question.kind === "consent" && FOLLOW.test(question.label);
}

function inspectPage(document: Document) {
  const dialogs = visible(document, DIALOG);
  const notices = visible(document, `${NOTICE}, dialog[open] h2, [role=dialog] h2`).map((el) => clean(el.textContent));
  const dialog = dialogs.find((el) => el.matches(".jobs-easy-apply-modal") ||
    visible(el, "h1, h2, h3").some((heading) => /^(?:easy apply|apply to\b|review your application)/i.test(clean(heading.textContent))));
  const statuses = visible(document, JOB_STATUS).map((el) => clean(el.textContent));
  const open = visible(document, "main button, button.jobs-apply-button").find((button) =>
    /^easy apply(?:\s+(?:to|for)\b.*)?$/i.test(buttonLabel(button)));
  return {
    dialog,
    open,
    rateLimited: notices.some((notice) => DAILY_LIMIT.test(notice)),
    confirmation: notices.find((notice) => CONFIRMED.test(notice)),
    applied: statuses.some((status) => APPLIED.test(status)),
    closed: statuses.some((status) => CLOSED.test(status)),
  };
}

function snapshot(html: string, url: string): LinkedInSnapshot {
  const { document } = parseHTML(html);
  const base = { driverId: ID, url, questions: [], errors: [] };
  const { dialog, open, rateLimited, confirmation, applied, closed } = inspectPage(document);
  if (rateLimited) return { ...base, state: "rate-limited" };
  const humanVerification = detectChallenge(document);
  if (humanVerification) return { ...base, state: "human-verification", humanVerification };
  if (!dialog) {
    if (confirmation) return { ...base, state: "confirmation", confirmationText: confirmation };

    if (applied) return { ...base, state: "already-applied" };
    if (closed) return { ...base, state: "closed" };
    if (open) return { ...base, state: "form", step: "posting", advance: { selector: selectorFor(open) } };
    throw new Error("LinkedIn: no Easy Apply control or recognised posting status");
  }

  const buttons = visible(dialog, "button");
  const next = buttons.find((button) => /^(?:next|review|continue to next step|review your application)$/i.test(buttonLabel(button)));
  const submit = buttons.find((button) => /^submit application$/i.test(buttonLabel(button)));
  if (confirmation && !submit && !next) return { ...base, state: "confirmation", confirmationText: confirmation };
  const headings = visible(dialog, "h2, h3, h4").map((el) => clean(el.textContent));
  const progress = visible(dialog, 'progress, [role=progressbar]')[0];
  const questions = readQuestions(document, dialog, ID).map((question): FormQuestion => (
    question.kind === "checkbox" && FOLLOW.test(question.label) ? { ...question, kind: "consent" } : question
  ));
  const errors = [...new Set(visible(dialog, '[role=alert], .artdeco-inline-feedback--error, .fb-dash-form-element__error-field, [id$="-error"]')
    .map((el) => clean(el.textContent)).filter(Boolean))];

  const review = headings.some((heading) => /^review your application$/i.test(heading));
  const reviewResumes = review
    ? [...new Set(visible(dialog, RESUME_NAME).map((el) => clean(el.textContent)).filter(Boolean))]
    : [];
  return {
    ...base,
    state: "form",
    step: JSON.stringify([headings, progress?.getAttribute("value") ?? progress?.getAttribute("aria-valuenow"),
      next && buttonLabel(next), !!submit, questions.map((q) => q.id)]),
    questions,
    errors,
    ...(next && !submit ? { advance: { selector: selectorFor(next) } } : {}),
    ...(submit ? { submit: { selector: selectorFor(submit) } } : {}),
    reviewResumes,
  };
}

interface LinkedInSnapshot extends FormSnapshot {
  reviewResumes?: string[];
}

export const linkedInDriver: AtsDriver = {
  id: ID,
  label: "LinkedIn Easy Apply",
  matches(url, html) {
    if (html === undefined) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || !/^(?:[a-z]{2,3}\.)?linkedin\.com$/i.test(parsed.hostname) ||
        !/^\/jobs(?:\/|$)/.test(parsed.pathname)) return false;
      const page = inspectPage(parseHTML(html).document);
      return !!(page.open || page.dialog || page.applied || page.closed || page.rateLimited);
    } catch {
      return false;
    }
  },
  snapshot,
  plan: planFormControls,
  declineConsent: isFollow,
  reviewErrors(form: LinkedInSnapshot, resume) {
    const expectedFile = resume?.fileRef.split(/[/\\]/).at(-1);
    const displayed = form.reviewResumes ?? [];
    const follow = form.questions.filter(isFollow);
    const badFileName = Boolean(expectedFile && (/\.enc$/i.test(expectedFile) || /\bgigradar-/i.test(expectedFile)));
    return [
      ...(!form.submit ? ["LinkedIn: the dialog did not reach a submittable review step"] : []),
      ...(badFileName ? ["LinkedIn: refusing to submit with an encrypted or tool-prefixed resume filename"] : []),
      ...(!expectedFile || displayed.length !== 1 || displayed[0] !== expectedFile
        ? ["LinkedIn: the review step does not show exactly the chosen resume"] : []),
      ...(follow.length !== 1 || follow[0]?.currentValue === "checked"
        ? ["LinkedIn: could not verify that Follow company is unticked"] : []),
    ];
  },
  submitAction(form) {
    return form.submit ? { type: "click", questionId: "", selector: form.submit.selector } : null;
  },
};
