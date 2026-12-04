// Greenhouse ATS driver (PANT-1857). Pure: it reads saved or live HTML with
// linkedom and returns data; it never touches a browser or the network.
//
// Two Greenhouse traps this driver exists for:
// - its dropdowns are react-select comboboxes. React ignores a synthetic
//   value set, so they are planned as a REAL click that opens the control
//   followed by a click on the option with the wanted visible text. The
//   options are not in the HTML until the control is open, so a closed
//   control snapshots with `options: undefined` and the engine verifies the
//   selected value after the fill.
// - a submit can be answered with an emailed security code. That is a
//   person's job: it snapshots as human-verification, not as an error and
//   never as success.
import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormSnapshot, ResolvedAnswer } from "../types.js";

const DRIVER_ID = "greenhouse";

const HOSTS = /^(job-)?boards(\.eu)?\.greenhouse\.io$/i;

const FORM_SELECTOR = "#application-form, #application_form";
const CONFIRMATION_SELECTOR = "#application_confirmation, #application-confirmation, .application-confirmation, .confirmation";
const CONFIRMATION_TEXT = /\b(thank you for applying|thanks for applying|your application has been (received|submitted))\b/i;
const SECURITY_CODE_SELECTOR = '[id^="security-input"], [id="security_code"], input[name="security_code"]';
const CLOSED_TEXT = /\b(no longer (open|available|accepting applications)|job (you are looking for )?(is|was) not found|position has been (filled|closed)|this job is closed)\b/i;
const ALREADY_APPLIED_TEXT = /\byou('ve| have) already (applied|submitted an application)\b/i;
const RATE_LIMITED_TEXT = /\b(too many (requests|applications)|rate limit(ed)?|try again later)\b/i;
const CONSENT_TEXT = /\b(consent|i agree|i acknowledge|i accept|i have read|privacy (policy|notice)|terms (of|and))\b/i;

function clean(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

/** A label's text as shown, minus the trailing required marker. */
function labelText(el: Element | null | undefined): string {
  return clean(el?.textContent).replace(/\s*\*\s*$/, "");
}

function hasRequiredMarker(el: Element | null | undefined): boolean {
  return /\*\s*$/.test(clean(el?.textContent));
}

/** An attribute selector, so ids with brackets ("question_7[]_1") need no CSS escaping. */
function byId(id: string): string {
  return `[id="${id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
}

function ancestor(el: Element, test: (e: Element) => boolean): Element | null {
  for (let cur = el.parentElement; cur; cur = cur.parentElement) if (test(cur)) return cur;
  return null;
}

function hasClass(el: Element, name: string): boolean {
  return (el.getAttribute("class") ?? "").split(/\s+/).includes(name);
}

function isRequired(control: Element): boolean {
  return control.hasAttribute("required") || control.getAttribute("aria-required") === "true";
}

function hiddenByStyle(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const style = (cur.getAttribute("style") ?? "").replace(/\s+/g, "").toLowerCase();
    if (style.includes("visibility:hidden") || style.includes("display:none")) return true;
  }
  return false;
}

function detectChallenge(document: Document): FormSnapshot["humanVerification"] | undefined {
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    const src = (frame.getAttribute("src") ?? "").toLowerCase();
    const title = (frame.getAttribute("title") ?? "").toLowerCase();
    if (hiddenByStyle(frame)) continue;
    // The reCAPTCHA badge ("anchor") frame is on every form; only the challenge ("bframe") frame needs a person.
    if (src.includes("recaptcha") && (src.includes("/bframe") || title.includes("challenge"))) return { kind: "recaptcha" };
    if (src.includes("hcaptcha.com") && (src.includes("challenge") || title.includes("challenge"))) return { kind: "hcaptcha" };
    if (src.includes("challenges.cloudflare.com")) return { kind: "cloudflare" };
  }
  return undefined;
}

function labelFor(document: Document, form: Element, control: Element): Element | null {
  const id = control.getAttribute("id");
  if (id) {
    const label = Array.from(form.querySelectorAll("label")).find((l) => l.getAttribute("for") === id);
    if (label) return label;
  }
  const own = control.getAttribute("aria-labelledby");
  if (own) {
    const el = document.getElementById(own.split(/\s+/)[0] ?? "");
    if (el) return el;
  }
  const group = ancestor(control, (e) => e.getAttribute("role") === "group" && e.hasAttribute("aria-labelledby"));
  if (group) {
    const el = document.getElementById((group.getAttribute("aria-labelledby") ?? "").split(/\s+/)[0] ?? "");
    if (el) return el;
  }
  return null;
}

function inputKind(control: Element): FormQuestion["kind"] {
  const type = (control.getAttribute("type") ?? "text").toLowerCase();
  const id = (control.getAttribute("id") ?? "").toLowerCase();
  const autocomplete = (control.getAttribute("autocomplete") ?? "").toLowerCase();
  if (type === "file") return "file";
  if (type === "email" || autocomplete === "email" || id === "email") return "email";
  if (type === "tel" || autocomplete === "tel" || id === "phone") return "tel";
  if (type === "url") return "url";
  if (type === "number") return "number";
  return "text";
}

function formatOf(control: Element): FormQuestion["format"] | undefined {
  const format: NonNullable<FormQuestion["format"]> = {};
  const maxLength = Number.parseInt(control.getAttribute("maxlength") ?? "", 10);
  if (Number.isFinite(maxLength) && maxLength > 0) format.maxLength = maxLength;
  const pattern = control.getAttribute("pattern") ?? "";
  if ((control.getAttribute("inputmode") ?? "").toLowerCase() === "numeric" || /^(\[0-9\]|\\d)[*+]$/.test(pattern)) format.digitsOnly = true;
  return Object.keys(format).length > 0 ? format : undefined;
}

function reactSelectQuestion(document: Document, form: Element, input: Element, control: Element): FormQuestion | undefined {
  const id = input.getAttribute("id");
  if (!id) return undefined;
  const label = labelFor(document, form, input);
  const text = labelText(label) || clean(input.getAttribute("aria-label"));
  const required = isRequired(input) || hasRequiredMarker(label);
  if (text === "") {
    if (required) throw new Error(`greenhouse: required dropdown "${id}" has no label`);
    return undefined;
  }
  const multi = control.querySelector('[class*="--is-multi"]') !== null || control.querySelector(".select__multi-value") !== null;
  const prefix = `react-select-${id}-option`;
  const options = Array.from(document.querySelectorAll('[role="option"], .select__option'))
    .filter((o) => (o.getAttribute("id") ?? "").startsWith(prefix))
    .map((o) => clean(o.textContent))
    .filter((o) => o !== "");
  const chosen = multi
    ? Array.from(control.querySelectorAll(".select__multi-value__label")).map((v) => clean(v.textContent))
    : [clean(control.querySelector(".select__single-value")?.textContent)];
  const currentValue = chosen.filter((v) => v !== "").join("; ");
  return {
    id,
    label: text,
    kind: multi ? "multiselect" : "select",
    required,
    ...(options.length > 0 ? { options: [...new Set(options)] } : {}),
    control: "react-select",
    selector: `.select__control:has(${byId(id)})`,
    ...(currentValue !== "" ? { currentValue } : {}),
  };
}

function groupQuestion(form: Element, fieldset: Element, inputs: Element[]): FormQuestion | undefined {
  const first = inputs[0];
  const firstId = first?.getAttribute("id");
  if (!first || !firstId) return undefined;
  const legend = fieldset.querySelector("legend");
  const type = (first.getAttribute("type") ?? "").toLowerCase();
  const labels = Array.from(form.querySelectorAll("label"));
  const optionLabel = (input: Element) => labelText(labels.find((l) => l.getAttribute("for") === input.getAttribute("id")));
  const required = hasRequiredMarker(legend) || inputs.some(isRequired) || fieldset.getAttribute("aria-required") === "true";
  const fieldsetId = fieldset.getAttribute("id");
  const container = fieldsetId ? byId(fieldsetId) : `fieldset:has(${byId(firstId)})`;

  if (type === "checkbox" && inputs.length === 1) {
    const own = optionLabel(first);
    const legendText = labelText(legend);
    const text = legendText && own && legendText !== own ? `${legendText} ${own}` : own || legendText;
    if (text === "") {
      if (required) throw new Error(`greenhouse: required checkbox "${firstId}" has no label`);
      return undefined;
    }
    return {
      id: firstId,
      label: text,
      kind: CONSENT_TEXT.test(text) ? "consent" : "checkbox",
      required,
      control: "native",
      selector: byId(firstId),
      ...(first.hasAttribute("checked") ? { currentValue: "checked" } : {}),
    };
  }

  const text = labelText(legend);
  if (text === "") {
    if (required) throw new Error(`greenhouse: required choice group "${firstId}" has no legend`);
    return undefined;
  }
  const options = inputs.map(optionLabel).filter((o) => o !== "");
  const checked = inputs.filter((i) => i.hasAttribute("checked")).map(optionLabel).join("; ");
  return {
    id: fieldsetId ?? firstId,
    label: text,
    kind: type === "radio" ? "radio" : "multiselect",
    required,
    options,
    control: type === "radio" ? "radio-group" : "checkbox-group",
    selector: container,
    ...(checked !== "" ? { currentValue: checked } : {}),
  };
}

function readQuestions(document: Document, form: Element): FormQuestion[] {
  const questions: FormQuestion[] = [];
  const seenGroups = new Set<Element>();

  for (const control of Array.from(form.querySelectorAll("input, textarea, select"))) {
    const tag = control.tagName.toLowerCase();
    const type = (control.getAttribute("type") ?? (tag === "input" ? "text" : "")).toLowerCase();
    if (["hidden", "submit", "button", "reset", "image"].includes(type)) continue;
    if (control.getAttribute("aria-hidden") === "true" || control.hasAttribute("disabled")) continue;
    if (control.matches(SECURITY_CODE_SELECTOR)) continue;

    const selectControl = ancestor(control, (e) => hasClass(e, "select__control"));
    if (selectControl) {
      if (control.getAttribute("role") !== "combobox") continue;
      const question = reactSelectQuestion(document, form, control, selectControl);
      if (question) questions.push(question);
      continue;
    }

    if (type === "checkbox" || type === "radio") {
      const fieldset = ancestor(control, (e) => e.tagName.toLowerCase() === "fieldset");
      if (fieldset) {
        if (seenGroups.has(fieldset)) continue;
        seenGroups.add(fieldset);
        const inputs = Array.from(fieldset.querySelectorAll(`input[type="${type}"]`));
        const question = groupQuestion(form, fieldset, inputs);
        if (question) questions.push(question);
        continue;
      }
    }

    const id = control.getAttribute("id");
    if (!id) continue;
    const label = labelFor(document, form, control);
    const text = labelText(label) || clean(control.getAttribute("aria-label"));
    const required = isRequired(control) || hasRequiredMarker(label);
    if (text === "") {
      if (required) throw new Error(`greenhouse: required field "${id}" has no label`);
      continue;
    }
    const base = { id, label: text, required, control: "native", selector: byId(id) };

    if (tag === "textarea") {
      const format = formatOf(control);
      const currentValue = control.textContent ?? "";
      questions.push({ ...base, kind: "textarea", ...(format ? { format } : {}), ...(currentValue !== "" ? { currentValue } : {}) });
    } else if (tag === "select") {
      const optionEls = Array.from(control.querySelectorAll("option"));
      const options = optionEls.filter((o) => (o.getAttribute("value") ?? clean(o.textContent)) !== "").map((o) => clean(o.textContent));
      const selected = optionEls.filter((o) => o.hasAttribute("selected") && (o.getAttribute("value") ?? "x") !== "").map((o) => clean(o.textContent));
      questions.push({
        ...base,
        kind: control.hasAttribute("multiple") ? "multiselect" : "select",
        options,
        ...(selected.length > 0 ? { currentValue: selected.join("; ") } : {}),
      });
    } else if (type === "checkbox") {
      questions.push({ ...base, kind: CONSENT_TEXT.test(text) ? "consent" : "checkbox", ...(control.hasAttribute("checked") ? { currentValue: "checked" } : {}) });
    } else if (type === "radio") {
      // A radio outside a fieldset has no question text of its own to answer.
      continue;
    } else {
      const format = formatOf(control);
      const currentValue = control.getAttribute("value") ?? "";
      questions.push({ ...base, kind: inputKind(control), ...(format ? { format } : {}), ...(currentValue !== "" && type !== "file" ? { currentValue } : {}) });
    }
  }
  return questions;
}

/** Errors the page displays, each prefixed with its field's label when the error names its field. */
function readErrors(document: Document, questions: FormQuestion[]): string[] {
  const errors: string[] = [];
  for (const el of Array.from(document.querySelectorAll('[id$="-error"], .helper-text--error, [role="alert"]'))) {
    const text = clean(el.textContent);
    if (text === "" || hiddenByStyle(el)) continue;
    const fieldId = (el.getAttribute("id") ?? "").replace(/-error$/, "");
    const question = fieldId ? questions.find((q) => q.id === fieldId) : undefined;
    const line = question ? `${question.label}: ${text}` : text;
    if (!errors.includes(line)) errors.push(line);
  }
  return errors;
}

function snapshot(html: string, url: string): FormSnapshot {
  const { document } = parseHTML(html);
  const base = { driverId: DRIVER_ID, url, questions: [] as FormQuestion[], errors: [] as string[] };
  const form = document.querySelector(FORM_SELECTOR);
  const bodyText = clean(document.body?.textContent ?? document.documentElement?.textContent);

  // A confirmation replaces the form; a page that still shows the form has not confirmed anything.
  if (!form) {
    const confirmation = document.querySelector(CONFIRMATION_SELECTOR);
    if (confirmation && clean(confirmation.textContent) !== "") {
      return { ...base, state: "confirmation", confirmationText: clean(confirmation.textContent).slice(0, 500) };
    }
    const heading = Array.from(document.querySelectorAll("h1, h2")).find((h) => CONFIRMATION_TEXT.test(clean(h.textContent)));
    if (heading) {
      const container = heading.parentElement ?? heading;
      return { ...base, state: "confirmation", confirmationText: clean(container.textContent).slice(0, 500) };
    }
  }

  if (document.querySelector(SECURITY_CODE_SELECTOR)) {
    // The prompt names the applicant's email address; it is not copied into the snapshot.
    return { ...base, state: "human-verification", humanVerification: { kind: "security-code", detail: "emailed verification code" } };
  }
  const challenge = detectChallenge(document);
  if (challenge) return { ...base, state: "human-verification", humanVerification: challenge };

  if (form) {
    const questions = readQuestions(document, form);
    return { ...base, state: "form", questions, errors: readErrors(document, questions) };
  }

  let errorParam = false;
  try {
    errorParam = new URL(url).searchParams.get("error") === "true";
  } catch {
    // Not a parseable URL: the page text decides.
  }
  if (ALREADY_APPLIED_TEXT.test(bodyText)) return { ...base, state: "already-applied" };
  if (CLOSED_TEXT.test(bodyText) || errorParam) return { ...base, state: "closed" };
  if (RATE_LIMITED_TEXT.test(bodyText)) return { ...base, state: "rate-limited" };
  throw new Error("greenhouse: no application form, confirmation or known notice found on the page");
}

function plan(snap: FormSnapshot, answers: ResolvedAnswer[]): FillAction[] {
  const actions: FillAction[] = [];
  for (const answer of answers) {
    const question = snap.questions.find((q) => q.id === answer.question.id);
    if (!question) throw new Error(`greenhouse: answer for a question that is not on the form: "${answer.question.label}"`);
    const { id: questionId, selector } = question;
    const wanted = answer.values ?? [answer.value];
    const have = (question.currentValue ?? "").split(";").map((v) => v.trim().toLowerCase());
    const missing = wanted.filter((v) => !have.includes(v.trim().toLowerCase()));

    switch (question.control) {
      case "react-select":
        // Real clicks only: open the control, then click the option by its visible text.
        for (const optionText of missing) {
          actions.push({ type: "click", questionId, selector });
          actions.push({ type: "click-option", questionId, selector: byId(`react-select-${questionId}-listbox`), optionText });
        }
        break;
      case "checkbox-group":
      case "radio-group":
        for (const optionText of missing) actions.push({ type: "click-option", questionId, selector, optionText });
        break;
      case "native":
        if (question.kind === "file") actions.push({ type: "upload", questionId, selector, fileRef: answer.value });
        else if (question.kind === "checkbox" || question.kind === "consent") actions.push({ type: "check", questionId, selector, checked: answer.value === "checked" });
        else if (question.kind === "select") actions.push({ type: "select-native", questionId, selector, optionText: answer.value });
        else if (question.kind === "multiselect") {
          // select-native picks one option; a second would replace the first.
          if (wanted.length !== 1 || wanted[0] === undefined) throw new Error(`greenhouse: cannot choose several options in the native list "${question.label}"`);
          actions.push({ type: "select-native", questionId, selector, optionText: wanted[0] });
        }
        else actions.push({ type: "type", questionId, selector, value: answer.value });
        break;
      default:
        throw new Error(`greenhouse: unknown control "${question.control}" for "${question.label}"`);
    }
  }
  return actions;
}

export const greenhouseDriver: AtsDriver = {
  id: DRIVER_ID,
  label: "Greenhouse",
  matches(url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    return HOSTS.test(parsed.hostname) || parsed.searchParams.has("gh_jid");
  },
  snapshot,
  plan,
  submitAction(snap) {
    if (snap.state !== "form") return null;
    return { type: "click", questionId: "", selector: 'form[id^="application"] [type="submit"]' };
  },
};
