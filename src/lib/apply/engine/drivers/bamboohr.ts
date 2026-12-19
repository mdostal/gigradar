// BambooHR careers driver (#529). Pure: it reads saved or live HTML with
// linkedom and returns data; it never touches a browser or the network.
//
// Two BambooHR traps this driver exists for:
// - its dropdowns are custom single-select widgets: a toggle (role=combobox)
//   that opens a listbox of role=option items. A generic select-all or value
//   set picks every option or none, and the form then refuses to submit with
//   no clear error. So a dropdown is planned as a REAL click that opens the
//   toggle and ONE click on the option with the wanted visible text. A field
//   is a multi-select only when the widget says so (aria-multiselectable);
//   anything else gets exactly one option.
// - a reCAPTCHA can answer the submit. That is a person's job: it snapshots
//   as human-verification (the engine hands the open page to the owner and
//   never retries headless), never as an error and never as success.
//
// A page is a confirmation only when it is a bamboohr.com page, the form and
// every submit control are gone, nothing asks for a person, and BambooHR's
// own confirmation message is visible.
//
// The selectors below mirror BambooHR's markup as hand-written fixtures
// record it. They still need one confirmation against a live page.
import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormSnapshot, ResolvedAnswer } from "../types.js";
import { byId, clean, detectChallenge, readLabel, tagOf, visible } from "./form-dom.js";
import { planFormControls, readErrors, readQuestions } from "./greenhouse.js";

const DRIVER_ID = "bamboohr";
const CONTROL = "bamboohr-select";

const HOST = /^[a-z0-9-]+\.bamboohr\.com$/i;
const CAREERS_PATH = /^\/careers\/\d+(?:\/[^/]*)?\/?$/i;

const SUBMIT_SELECTOR = 'button[type="submit"], input[type="submit"]';
const APPLY_TEXT = /^apply(\s+(for\s+this\s+(job|position)|now))?$/i;
const PLACEHOLDER = /^[\s\-–—]*(select|choose)\b[^a-z]*[\s\-–—.]*$/i;
const CONFIRMATION_TEXT = /\b(thank(s| you) for applying|(your )?application (was |has been )?(successfully )?(submitted|received|sent))\b/i;
const CAPTCHA_ERROR_TEXT = /\b(re-?captcha|captcha|not a robot|verify (that )?you('re| are) (a )?human)\b/i;
const CLOSED_TEXT = /\b(no longer (open|available|accepting applications)|(job|position) (is|has been) (closed|filled)|job (was )?not found)\b/i;
const RATE_LIMITED_TEXT = /\b(too many (requests|applications)|rate limit(ed)?|try again later)\b/i;
const CONFIRMATION_MAX = 200;

function isBambooHrUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return (protocol === "https:" || protocol === "http:") && HOST.test(hostname);
  } catch {
    return false;
  }
}

function unaddressable(label: string, why: string): Error {
  return new Error(`${DRIVER_ID}: cannot address required dropdown${label ? ` "${label}"` : ""}: ${why}`);
}

function toggleLabel(document: Document, form: Element, toggle: Element): { text: string; required: boolean } {
  const ref = (toggle.getAttribute("aria-labelledby") ?? "").trim().split(/\s+/)[0];
  const id = toggle.getAttribute("id");
  const node = (ref ? document.getElementById(ref) : null)
    ?? (id ? Array.from(form.querySelectorAll("label")).find((l) => l.getAttribute("for") === id) ?? null : null);
  const label = readLabel(node);
  return { text: label.text || clean(toggle.getAttribute("aria-label")), required: label.required };
}

/** The hidden input BambooHR posts the dropdown's value in: the field's own key. */
function valueInput(toggle: Element): Element | undefined {
  for (let cur = toggle.parentElement; cur && tagOf(cur) !== "form"; cur = cur.parentElement) {
    const inputs = Array.from(cur.querySelectorAll('input[type="hidden"][name]'));
    if (cur.querySelectorAll('[role="combobox"]').length > 1) return undefined;
    if (inputs.length === 1) return inputs[0];
    if (inputs.length > 1) return undefined;
  }
  return undefined;
}

/** One BambooHR dropdown, or undefined for an optional one that cannot be read. */
function selectQuestion(document: Document, form: Element, toggle: Element): FormQuestion | undefined {
  const label = toggleLabel(document, form, toggle);
  const hidden = valueInput(toggle);
  const required = label.required || toggle.getAttribute("aria-required") === "true" || hidden?.hasAttribute("required") === true;
  const toggleId = toggle.getAttribute("id");
  const listId = (toggle.getAttribute("aria-controls") || toggle.getAttribute("aria-owns") || "").trim();
  const give = (why: string): undefined => {
    if (required) throw unaddressable(label.text, why);
    return undefined;
  };
  if (label.text === "") return give("it has no label");
  if (!toggleId) return give("the dropdown has no id");
  if (!listId) return give("the dropdown names no option list");

  const list = document.getElementById(listId);
  const shown = list && visible(document, byId(listId)).length > 0 ? list : null;
  const multi = toggle.getAttribute("aria-multiselectable") === "true" || list?.getAttribute("aria-multiselectable") === "true";
  const options = shown ? visible(shown, '[role="option"]').map((o) => clean(o.textContent)).filter((o) => o !== "") : [];
  const toggleText = clean(toggle.textContent);
  const chosen = multi && shown
    ? visible(shown, '[role="option"][aria-selected="true"]').map((o) => clean(o.textContent))
    : PLACEHOLDER.test(toggleText) ? [] : multi ? toggleText.split(/\s*,\s*/) : [toggleText];
  const currentValue = chosen.filter((v) => v !== "").join("; ");
  return {
    id: hidden?.getAttribute("name") ?? toggleId,
    label: label.text,
    kind: multi ? "multiselect" : "select",
    required,
    ...(options.length > 0 ? { options: [...new Set(options)] } : {}),
    optionsSelector: byId(listId),
    control: CONTROL,
    selector: byId(toggleId),
    ...(currentValue !== "" ? { currentValue } : {}),
  };
}

function readForm(document: Document, form: Element): FormQuestion[] {
  const toggles = visible(form, '[role="combobox"]').filter((t) => !t.hasAttribute("disabled") && t.getAttribute("aria-disabled") !== "true");
  const own = new Set<Element>(toggles);
  const selects = new Map<Element, FormQuestion>();
  for (const toggle of toggles) {
    const hidden = valueInput(toggle);
    if (hidden) own.add(hidden);
    const question = selectQuestion(document, form, toggle);
    if (question) selects.set(toggle, question);
  }
  const natives = readQuestions(document, form, DRIVER_ID, own);
  // Back into page order: the engine fills top to bottom.
  const order = Array.from(form.querySelectorAll('input, textarea, select, [role="combobox"]'));
  const at = (question: FormQuestion): number => {
    const toggle = [...selects].find(([, q]) => q === question)?.[0];
    const el = toggle ?? form.querySelector(question.selector) ?? undefined;
    return el ? order.indexOf(el) : order.length;
  };
  return [...natives, ...selects.values()].sort((a, b) => at(a) - at(b));
}

function challengeOf(document: Document): FormSnapshot["humanVerification"] | undefined {
  const challenge = detectChallenge(document);
  if (challenge) return challenge;
  // A checkbox reCAPTCHA ("I'm not a robot") is a person's click; the invisible badge is not.
  const widget = visible(document, ".g-recaptcha").find((el) => (el.getAttribute("data-size") ?? "").toLowerCase() !== "invisible");
  if (widget) return { kind: "recaptcha", detail: "reCAPTCHA checkbox" };
  // BambooHR refusing the submit because its reCAPTCHA did not pass.
  const refusal = visible(document, '[role="alert"], [id$="-error"], .fab-FormNote--error')
    .map((el) => clean(el.textContent))
    .find((text) => CAPTCHA_ERROR_TEXT.test(text));
  if (refusal) return { kind: "recaptcha", detail: "BambooHR reported a failed reCAPTCHA check" };
  return undefined;
}

function readConfirmation(document: Document): string | undefined {
  if (visible(document, `form, ${SUBMIT_SELECTOR}`).length > 0) return undefined;
  const text = visible(document, 'h1, h2, h3, [role="status"]')
    .map((el) => clean(el.textContent))
    .find((t) => CONFIRMATION_TEXT.test(t));
  return text?.slice(0, CONFIRMATION_MAX);
}

function snapshot(html: string, url: string): FormSnapshot {
  if (!isBambooHrUrl(url)) throw new Error(`${DRIVER_ID}: not a BambooHR page: ${url}`);
  const { document } = parseHTML(html);
  const base = { driverId: DRIVER_ID, url, questions: [] as FormQuestion[], errors: [] as string[] };

  // Anything that needs a person comes first: it can sit on top of the form or a thank-you.
  const challenge = challengeOf(document);
  if (challenge) return { ...base, state: "human-verification", humanVerification: challenge };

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
    };
  }

  const confirmation = readConfirmation(document);
  if (confirmation !== undefined) return { ...base, state: "confirmation", confirmationText: confirmation };

  const bodyText = clean(document.body?.textContent ?? document.documentElement?.textContent);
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

function plan(snap: FormSnapshot, answers: ResolvedAnswer[]): FillAction[] {
  return answers.flatMap((answer): FillAction[] => {
    const question = snap.questions.find((q) => q.id === answer.question.id);
    if (!question) throw new Error(`${DRIVER_ID}: answer for a question that is not on the form: "${answer.question.label}"`);
    if (question.control !== CONTROL) return planFormControls(snap, [answer]);

    const { id: questionId, selector, optionsSelector } = question;
    const wanted = answer.values ?? [answer.value];
    if (question.kind !== "multiselect" && wanted.length !== 1) {
      throw new Error(`${DRIVER_ID}: "${question.label}" takes one option, not ${wanted.length}`);
    }
    if (!optionsSelector) throw new Error(`${DRIVER_ID}: "${question.label}" has no option list`);
    const have = (question.currentValue ?? "").split(";").map((v) => v.trim().toLowerCase());
    // Real clicks only: open the toggle, then click ONE option by its visible text.
    return wanted
      .filter((v) => !have.includes(v.trim().toLowerCase()))
      .flatMap((optionText): FillAction[] => [
        { type: "click", questionId, selector },
        { type: "click-option", questionId, selector: optionsSelector, optionSelector: '[role="option"]', optionText },
      ]);
  });
}

export const bambooHrDriver: AtsDriver = {
  id: DRIVER_ID,
  label: "BambooHR",
  /** A company's BambooHR careers posting: `https://<company>.bamboohr.com/careers/<id>`. */
  matches(url) {
    if (!isBambooHrUrl(url)) return false;
    return CAREERS_PATH.test(new URL(url).pathname);
  },
  snapshot,
  plan,
  submitAction(snap) {
    return snap.state === "form" && snap.step === "application" && snap.submit ? { type: "click", questionId: "", selector: snap.submit.selector } : null;
  },
};
