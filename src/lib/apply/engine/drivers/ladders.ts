// Ladders (theladders.com) apply driver (PANT-1960). Pure: HTML in, data
// out; it never touches a browser or the network.
//
// Ladders applies in steps on its own site: the posting's Apply button, then
// resume upload, contact, employment, work eligibility, voluntary
// self-identification and a review step that submits. Every step is read
// with the shared field reader (greenhouse.ts readQuestions), so answers
// come from answer memory and a required question memory lacks stops the
// run as needs-answer before anything is typed on that step.
//
// Ladders sells paid services on the same pages (resume writing, premium
// upgrades, discounts). Those are never an application step: a control
// whose text or container reads as an offer is never chosen as Apply, Next
// or Submit, a marketing opt-in box is declined, and a page that is only an
// offer is not a page this driver understands (snapshot throws), so the
// engine stops instead of clicking through it.
//
// NOT LIVE-VERIFIED: no Ladders account was available while this was built.
// The markup read here is written against invented fixtures
// (__fixtures__/ladders/); confirm it against a live application before
// relying on it.
import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormSnapshot, ResolvedAnswer } from "../types.js";
import { clean, detectChallenge, visible } from "./form-dom.js";
import { planFormControls, readQuestions } from "./greenhouse.js";

const ID = "ladders";

/** Paid services and promotions. A control or block that reads like this is never part of applying. */
export const LADDERS_UPSELL =
  /\b(?:premium|upgrade|discount|\d+\s?% off|promo(?:tion)?|coupon|special offer|resume (?:writing|review|rewrite|makeover)|professional(?:ly)? (?:written )?resume|career coach(?:ing)?|boost (?:your|my) (?:profile|application)|featured applicant|pricing|subscribe|subscription|free trial|buy|purchase|checkout|paid service)\b/i;
const UPSELL_CONTAINER = /(?:^|[\s_-])(?:upsell|promo|offer|premium|paywall|ad|ads|advert|banner-ad)(?:$|[\s_-])/i;
const MARKETING_OPT_IN = /\b(?:special offers|promotions?|partner offers|marketing|newsletter|career services|from our partners)\b/i;

const APPLY = /^(?:apply|apply now|easy apply|quick apply|apply on ladders)$/i;
const NEXT = /^(?:next|continue|save (?:and|&) continue|review|review (?:my |your )?application)$/i;
const SUBMIT = /^(?:submit|submit (?:my |your )?application|send (?:my |your )?application)$/i;
const CLOSED =
  /\b(?:no longer accepting applications|not currently accepting applications|this job (?:is|has) (?:closed|expired)|job (?:is )?closed|position (?:has been )?filled)\b/i;
const APPLIED = /\b(?:you(?:'ve| have) already applied|already applied to this job)\b|^applied(?: on\b.*)?$/i;
const CONFIRMED = /\b(?:(?:your )?application (?:has been |was )?(?:submitted|sent|received)|thanks? (?:you )?for applying)\b/i;
const STATUS = "main h1, main h2, h1, h2, [role=status], [role=alert], [class*='job-status'], [class*='closed']";
const RESUME_NAME = "[class*='resume-file'], [data-resume-file]";

/** True when the element, or an ancestor, is a paid-services block. */
function inUpsell(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (UPSELL_CONTAINER.test(cur.getAttribute("class") ?? "") || cur.hasAttribute("data-upsell")) return true;
  }
  return false;
}

function controlLabel(el: Element): string {
  return clean(el.getAttribute("aria-label") || el.textContent || el.getAttribute("value"));
}

/** A real application control: its own text names the step, and nothing about it is an offer. */
function isApplicationControl(el: Element, pattern: RegExp): boolean {
  const label = controlLabel(el);
  if (!pattern.test(label) || LADDERS_UPSELL.test(label) || inUpsell(el)) return false;
  const href = el.getAttribute("href");
  if (href !== null) {
    const target = URL.parse(href, "https://www.theladders.com");
    if (!target || !/(^|\.)theladders\.com$/i.test(target.hostname) || LADDERS_UPSELL.test(target.pathname.replace(/[-/]/g, " "))) return false;
  }
  return true;
}

function selectorFor(el: Element): string {
  if (el.id && !/[\x00-\x1f"\\]/.test(el.id)) return `[id="${el.id}"]`;
  const parent = el.parentElement;
  if (!parent) return el.localName;
  return `${selectorFor(parent)} > ${el.localName}:nth-child(${Array.from(parent.children).indexOf(el) + 1})`;
}

function statusTexts(document: Document): string[] {
  return visible(document, STATUS).filter((el) => !inUpsell(el)).map((el) => clean(el.textContent)).filter(Boolean);
}

/** The application form on the page: a visible form outside any offer block that has a Next or Submit control. */
function applicationForm(document: Document): Element | undefined {
  return visible(document, "form").find((form) => !inUpsell(form) &&
    visible(form, "button, input[type=submit]").some((b) => isApplicationControl(b, NEXT) || isApplicationControl(b, SUBMIT)));
}

interface LaddersSnapshot extends FormSnapshot {
  /** File questions' accepted extensions (".docx"), from the input's accept attribute. */
  fileAccept?: Record<string, string[]>;
  /** The resume file name(s) the review step shows. */
  reviewResumes?: string[];
}

function snapshot(html: string, url: string): LaddersSnapshot {
  const { document } = parseHTML(html);
  const base = { driverId: ID, url, questions: [] as FormQuestion[], errors: [] as string[] };
  const humanVerification = detectChallenge(document);
  if (humanVerification) return { ...base, state: "human-verification", humanVerification };

  const form = applicationForm(document);
  const statuses = statusTexts(document);
  if (!form) {
    const confirmation = statuses.find((text) => CONFIRMED.test(text));
    if (confirmation) return { ...base, state: "confirmation", confirmationText: confirmation.slice(0, 200) };
    if (statuses.some((text) => APPLIED.test(text))) return { ...base, state: "already-applied" };
    if (statuses.some((text) => CLOSED.test(text))) return { ...base, state: "closed" };
    const apply = visible(document, "main button, main a[href], button, a[href]").find((el) => isApplicationControl(el, APPLY));
    if (apply) return { ...base, state: "form", step: "posting", advance: { selector: selectorFor(apply) } };
    const offer = visible(document, "h1, h2, a[href], button").some((el) => LADDERS_UPSELL.test(controlLabel(el)) || inUpsell(el));
    throw new Error(offer
      ? "Ladders: the page is a paid-services offer, not an application step"
      : "Ladders: no application form, Apply control or recognised posting status");
  }

  const questions = readQuestions(document, form, ID).map((question): FormQuestion =>
    question.kind === "checkbox" && MARKETING_OPT_IN.test(question.label) ? { ...question, kind: "consent" } : question);
  const fileAccept: Record<string, string[]> = {};
  for (const question of questions) {
    if (question.kind !== "file") continue;
    const input = form.querySelector(question.selector);
    const accept = (input?.getAttribute("accept") ?? "").split(",").map((ext) => ext.trim().toLowerCase()).filter((ext) => ext.startsWith("."));
    if (accept.length > 0) fileAccept[question.id] = accept;
  }
  const buttons = visible(form, "button, input[type=submit]");
  const next = buttons.find((b) => isApplicationControl(b, NEXT));
  const submit = buttons.find((b) => isApplicationControl(b, SUBMIT));
  const heading = visible(form, "h1, h2, h3, legend").filter((el) => !inUpsell(el)).map((el) => clean(el.textContent))[0] ?? "";
  const current = visible(document, "[aria-current=step], [aria-current=true]").map((el) => clean(el.textContent))[0] ?? "";
  const errors = [...new Set(visible(form, "[role=alert], [class*='field-error'], [id$='-error']")
    .map((el) => clean(el.textContent)).filter(Boolean))];
  const reviewResumes = [...new Set(visible(form, RESUME_NAME).map((el) => clean(el.textContent)).filter(Boolean))];
  return {
    ...base,
    state: "form",
    step: JSON.stringify([heading, current, questions.map((q) => q.id), !!submit]),
    questions,
    errors,
    ...(next && !submit ? { advance: { selector: selectorFor(next) } } : {}),
    ...(submit ? { submit: { selector: selectorFor(submit) } } : {}),
    ...(Object.keys(fileAccept).length > 0 ? { fileAccept } : {}),
    ...(reviewResumes.length > 0 ? { reviewResumes } : {}),
  };
}

const extensionOf = (fileRef: string): string => (fileRef.split(/[/\\]/).at(-1)?.match(/\.[a-z0-9]+$/i)?.[0] ?? "").toLowerCase();

function plan(form: FormSnapshot, answers: ResolvedAnswer[]): FillAction[] {
  const accept = (form as LaddersSnapshot).fileAccept ?? {};
  for (const answer of answers) {
    const allowed = accept[answer.question.id];
    if (answer.question.kind !== "file" || !allowed) continue;
    const ext = extensionOf(answer.value);
    if (!allowed.includes(ext)) {
      throw new Error(`Ladders: "${answer.question.label}" takes ${allowed.join(", ")}; the chosen file is ${ext || "without an extension"}`);
    }
  }
  return planFormControls(form, answers);
}

export const laddersDriver: AtsDriver = {
  id: ID,
  label: "Ladders",
  matches(url) {
    const parsed = URL.parse(url);
    if (!parsed || parsed.protocol !== "https:" || !/^(?:www\.)?theladders\.com$/i.test(parsed.hostname)) return false;
    return /^\/(?:job\/[^/]*_\d{4,}(?:\/|$)|jobs?\/apply\b|apply\b)/.test(parsed.pathname);
  },
  snapshot,
  plan,
  /** An optional marketing opt-in ("send me special offers") is left unticked. */
  declineConsent: (question) => MARKETING_OPT_IN.test(question.label),
  reviewErrors(form: LaddersSnapshot, resume) {
    const expected = resume?.fileRef.split(/[/\\]/).at(-1);
    const shown = form.reviewResumes ?? [];
    const hasResumeInput = form.questions.some((q) => q.kind === "file" && /\b(?:resume|cv|curriculum vitae)\b/i.test(q.label));
    const badFileName = Boolean(expected && (/\.enc$/i.test(expected) || /\bgigradar-/i.test(expected)));
    const missingOrWrongResume =
      Boolean(expected) &&
      (shown.length > 0
        ? shown.length !== 1 || shown[0] !== expected
        : !hasResumeInput);
    return [
      ...(!form.submit ? ["Ladders: the application did not reach a submittable step"] : []),
      ...(badFileName ? ["Ladders: refusing to submit with an encrypted or tool-prefixed resume filename"] : []),
      ...(missingOrWrongResume ? ["Ladders: the review step does not show exactly the chosen resume"] : []),
      ...form.questions.filter((q) => q.kind === "consent" && MARKETING_OPT_IN.test(q.label) && q.currentValue === "checked")
        .map((q) => `Ladders: the marketing opt-in "${q.label}" is still ticked`),
    ];
  },
  submitAction(form) {
    return form.state === "form" && form.submit ? { type: "click", questionId: "", selector: form.submit.selector } : null;
  },
};

// Exposed for tests: an element that reads as an offer is never an application control.
export const __test = { isApplicationControl, inUpsell };
