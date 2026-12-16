// One-click apply on the major job boards (PANT-1963): Indeed Apply and
// ZipRecruiter 1-Click. Pure: HTML in, data out; it never touches a browser
// or the network. The engine drives it, and every submit it offers goes
// through the engine's submit decision (evaluateAutoFire() and
// attemptSubmit() in the queue), like every other driver.
//
// A board posting either applies on the board itself (Indeed Apply,
// ZipRecruiter's 1-Click or its own apply form) or sends the applicant to
// the employer's site. Only the first is this driver's: a posting whose
// only apply control leaves for the employer is not a page it understands
// (snapshot throws), so the engine stops instead of following it. That
// job is applied through the employer's ATS URL the source read off the
// card (`gig.applyUrl`), with that ATS's own driver.
//
// Every step is read with the shared field reader (greenhouse.ts
// readQuestions), so answers come from answer memory and a required
// question memory lacks stops the run as needs-answer before anything is
// typed on that step.
//
// NOT LIVE-VERIFIED: no board account was available while this was built.
// The control wording and markup read here are written against invented
// fixtures (__fixtures__/indeed/, __fixtures__/ziprecruiter/); confirm
// them against a live application before relying on them.
import { parseHTML } from "linkedom";
import { jobBoardListing, type JobBoard } from "../../../store/listing-identity.js";
import type { AtsDriver, FormQuestion, FormSnapshot } from "../types.js";
import { clean, detectChallenge, visible } from "./form-dom.js";
import { planFormControls, readQuestions } from "./greenhouse.js";

/** An optional box that signs the applicant up for something besides this application. */
const MARKETING_OPT_IN = /\b(?:special offers|promotions?|partner offers|marketing|newsletter|job alerts|similar jobs|from our partners)\b/i;
const STATUS = "main h1, main h2, h1, h2, [role=status], [role=alert], [class*='job-status'], [class*='applied'], [class*='expired'], [class*='closed']";
const RESUME_NAME = "[class*='resume-file'], [data-resume-file]";

export interface BoardApplySpec {
  id: string;
  label: string;
  board: JobBoard;
  /** The board's registrable domain. */
  domain: string;
  /** Board apply-flow routes (path + query) that are not a listing URL. */
  applyRoute: RegExp;
  /** Opens the board's own apply flow from the posting. */
  apply: RegExp;
  /** Submits from the posting in one click, with the profile the board holds. */
  oneClick?: RegExp;
  /** Leaves for the employer's own site. */
  offsite: RegExp;
  next: RegExp;
  submit: RegExp;
  confirmed: RegExp;
  applied: RegExp;
  closed: RegExp;
}

interface BoardSnapshot extends FormSnapshot {
  /** The resume file name(s) the review step shows. */
  reviewResumes?: string[];
}

function selectorFor(el: Element): string {
  if (el.id && !/[\x00-\x1f"\\]/.test(el.id)) return `[id="${el.id}"]`;
  const parent = el.parentElement;
  if (!parent) return el.localName;
  return `${selectorFor(parent)} > ${el.localName}:nth-child(${Array.from(parent.children).indexOf(el) + 1})`;
}

function controlLabel(el: Element): string {
  return clean(el.getAttribute("aria-label") || el.textContent || el.getAttribute("value"));
}

export function boardApplyDriver(spec: BoardApplySpec): AtsDriver {
  const onBoard = (host: string) => host === spec.domain || host.endsWith(`.${spec.domain}`);
  /** A control on the board's own pages whose text names the step; a link leaving the board never is. */
  const isControl = (el: Element, pattern: RegExp) => {
    if (!pattern.test(controlLabel(el))) return false;
    const href = el.getAttribute("href");
    if (href === null) return true;
    const target = URL.parse(href, `https://www.${spec.domain}`);
    return !!target && target.protocol === "https:" && onBoard(target.hostname.toLowerCase());
  };
  const formControls = (form: Element) => visible(form, "button, input[type=submit]");
  const applicationForm = (document: Document) => visible(document, "form").find((form) =>
    formControls(form).some((b) => isControl(b, spec.next) || isControl(b, spec.submit) || (spec.oneClick && isControl(b, spec.oneClick))));

  function snapshot(html: string, url: string): BoardSnapshot {
    const { document } = parseHTML(html);
    const base = { driverId: spec.id, url, questions: [] as FormQuestion[], errors: [] as string[] };
    const humanVerification = detectChallenge(document);
    if (humanVerification) return { ...base, state: "human-verification", humanVerification };

    const statuses = visible(document, STATUS).map((el) => clean(el.textContent)).filter(Boolean);
    const confirmation = statuses.find((text) => spec.confirmed.test(text));
    if (confirmation) return { ...base, state: "confirmation", confirmationText: confirmation.slice(0, 200) };
    if (statuses.some((text) => spec.applied.test(text))) return { ...base, state: "already-applied" };

    const form = applicationForm(document);
    if (!form) {
      if (statuses.some((text) => spec.closed.test(text))) return { ...base, state: "closed" };
      const controls = visible(document, "main button, main a[href], button, a[href]");
      const oneClick = spec.oneClick && controls.find((el) => isControl(el, spec.oneClick!));
      if (oneClick) return { ...base, state: "form", step: "posting", submit: { selector: selectorFor(oneClick) } };
      const apply = controls.find((el) => isControl(el, spec.apply));
      if (apply) return { ...base, state: "form", step: "posting", advance: { selector: selectorFor(apply) } };
      if (controls.some((el) => spec.offsite.test(controlLabel(el)))) {
        throw new Error(`${spec.label}: this posting applies on the employer's own site, not through ${spec.label}; apply through the employer's ATS link instead`);
      }
      throw new Error(`${spec.label}: no application form, apply control or recognised posting status`);
    }

    const questions = readQuestions(document, form, spec.id).map((question): FormQuestion =>
      question.kind === "checkbox" && MARKETING_OPT_IN.test(question.label) ? { ...question, kind: "consent" } : question);
    const buttons = formControls(form);
    const next = buttons.find((b) => isControl(b, spec.next));
    const submit = buttons.find((b) => isControl(b, spec.submit) || (spec.oneClick !== undefined && isControl(b, spec.oneClick)));
    const heading = visible(form, "h1, h2, h3, legend").map((el) => clean(el.textContent))[0] ?? "";
    const errors = [...new Set(visible(form, "[role=alert], [class*='field-error'], [id$='-error']").map((el) => clean(el.textContent)).filter(Boolean))];
    const reviewResumes = [...new Set(visible(form, RESUME_NAME).map((el) => clean(el.textContent)).filter(Boolean))];
    return {
      ...base,
      state: "form",
      step: JSON.stringify([heading, questions.map((q) => q.id), !!submit]),
      questions,
      errors,
      ...(next && !submit ? { advance: { selector: selectorFor(next) } } : {}),
      ...(submit ? { submit: { selector: selectorFor(submit) } } : {}),
      ...(reviewResumes.length > 0 ? { reviewResumes } : {}),
    };
  }

  return {
    id: spec.id,
    label: spec.label,
    matches(url) {
      const parsed = URL.parse(url);
      if (!parsed || parsed.protocol !== "https:" || !onBoard(parsed.hostname.toLowerCase())) return false;
      return jobBoardListing(parsed.href)?.board === spec.board || spec.applyRoute.test(`${parsed.pathname}${parsed.search}`);
    },
    snapshot,
    plan: planFormControls,
    declineConsent: (question) => MARKETING_OPT_IN.test(question.label),
    reviewErrors(form: BoardSnapshot, resume) {
      const expected = resume?.fileRef.split(/[/\\]/).at(-1);
      const shown = form.reviewResumes ?? [];
      const hasResumeInput = form.questions.some((q) => q.kind === "file" && /\b(?:resume|cv|curriculum vitae)\b/i.test(q.label));
      const isBlindOneClick = Boolean(spec.oneClick && form.step === "posting" && form.questions.length === 0 && shown.length === 0);
      const badFileName = Boolean(expected && (/\.enc$/i.test(expected) || /\bgigradar-/i.test(expected)));
      const missingOrWrongResume =
        Boolean(expected) &&
        !isBlindOneClick &&
        (shown.length > 0
          ? shown.length !== 1 || shown[0] !== expected
          : !hasResumeInput);
      return [
        ...(!form.submit ? [`${spec.label}: the application did not reach a submittable step`] : []),
        ...(isBlindOneClick ? [`${spec.label}: refusing blind 1-Click Apply without a review step or resume verification`] : []),
        ...(badFileName ? [`${spec.label}: refusing to submit with an encrypted or tool-prefixed resume filename`] : []),
        ...(missingOrWrongResume ? [`${spec.label}: the review step does not show exactly the chosen resume`] : []),
        ...form.questions.filter((q) => q.kind === "consent" && MARKETING_OPT_IN.test(q.label) && q.currentValue === "checked")
          .map((q) => `${spec.label}: the opt-in "${q.label}" is still ticked`),
      ];
    },
    submitAction(form) {
      return form.state === "form" && form.submit ? { type: "click", questionId: "", selector: form.submit.selector } : null;
    },
  };
}

/**
 * Indeed Apply: the posting's "Apply now" (Indeed's own apply, not "Apply
 * on company site") opens a multi-step form on smartapply.indeed.com:
 * contact, resume, the employer's questions, review, submit.
 */
export const indeedDriver = boardApplyDriver({
  id: "indeed",
  label: "Indeed",
  board: "indeed",
  domain: "indeed.com",
  applyRoute: /^\/(?:beta\/)?indeedapply\//,
  apply: /^(?:apply now|easily apply|apply with indeed)$/i,
  offsite: /^(?:apply on company site|apply on employer site)$/i,
  next: /^(?:continue|next|review (?:your )?application)$/i,
  submit: /^(?:submit|submit (?:your |my )?application)$/i,
  confirmed: /\b(?:your application has been submitted|application submitted|thanks? (?:you )?for applying)\b/i,
  applied: /\b(?:you(?:'ve| have)? applied(?: to this job| on\b)|already applied)\b|^applied(?: on\b.*)?$/i,
  closed: /\b(?:this job has expired(?: on indeed)?|no longer accepting applications|job (?:has )?expired)\b/i,
});

/**
 * ZipRecruiter: "1-Click Apply" submits from the posting with the profile
 * ZipRecruiter holds (the submit decision is asked before that click);
 * "Apply" opens ZipRecruiter's own form with the employer's questions.
 */
export const zipRecruiterDriver = boardApplyDriver({
  id: "ziprecruiter",
  label: "ZipRecruiter",
  board: "ziprecruiter",
  domain: "ziprecruiter.com",
  applyRoute: /^\/(?:candidate\/)?apply(?:\/|\?|$)/,
  apply: /^(?:apply|apply now|quick apply)$/i,
  oneClick: /^(?:1-click apply|one-click apply|1 click apply)$/i,
  offsite: /^(?:apply on company site|apply on employer site|continue to (?:the )?(?:company|employer) site)$/i,
  next: /^(?:continue|next)$/i,
  submit: /^(?:submit|submit application|send application)$/i,
  confirmed: /\b(?:application (?:has been )?(?:submitted|sent)|thanks? (?:you )?for applying)\b/i,
  applied: /\b(?:you applied|already applied)\b|^applied(?: on\b.*)?$/i,
  closed: /\b(?:no longer accepting applications|this job (?:is|has) (?:closed|expired)|job (?:is )?closed)\b/i,
});
