import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormSnapshot, ResolvedAnswer } from "../types.js";

const FIELD = '.ashby-application-form-field-entry, [class*="_fieldEntry_"]';
const YES_NO = '.ashby-application-form-input-yesno-option, button[type="button"], button[role="radio"]';
const INPUT = 'input:not([type="hidden"]), textarea, select';
const SUBMIT = '.ashby-application-form-submit-button, button[type="submit"], input[type="submit"]';
const OPTION = '[role="option"]';
const CONSENT = /\b(consent|i agree|i acknowledge|i accept|i have read|privacy (policy|notice)|terms (of|and))\b/i;

function text(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function attr(name: string, value: string): string {
  return `[${name}="${value.replace(/["\\]/g, "\\$&")}"]`;
}

function visible(el: Element): boolean {
  return !el.closest('[hidden], [aria-hidden="true"], template, [style*="display: none"], [style*="display:none"]');
}

function address(document: Document, el: Element): string | undefined {
  for (const name of ["id", "name"]) {
    const value = el.getAttribute(name);
    if (value) {
      const selector = attr(name, value);
      if (document.querySelectorAll(selector).length === 1) return selector;
    }
  }
  return undefined;
}

function required(el: Element): boolean {
  return el.hasAttribute("required") || el.getAttribute("aria-required") === "true";
}

function questionFor(document: Document, field: Element): FormQuestion | undefined {
  const controls = Array.from(field.querySelectorAll(INPUT)).filter((el) => visible(el) && !el.hasAttribute("disabled"));
  const buttons = Array.from(field.querySelectorAll(YES_NO))
    .filter((el) => visible(el) && !el.hasAttribute("disabled") && /^(yes|no)$/i.test(text(el.textContent)));
  const group = buttons.length > 0;
  const input = controls[0];
  const control = group ? field : input;
  const heading = field.querySelector("legend, .ashby-application-form-question-title, label");
  const rawLabel = text(heading?.textContent ?? control?.getAttribute("aria-label"));
  const label = rawLabel.replace(/^\*\s*|\s*\*$/, "").trim();
  const isRequired = required(field) || controls.some(required) || label !== rawLabel ||
    Array.from(heading?.classList ?? []).some((name) => name.startsWith("_required_"));
  const fieldId = field.getAttribute("data-field-entry-id");
  const fieldSelector = fieldId ? attr("data-field-entry-id", fieldId) : address(document, field);
  const uniqueField = fieldSelector && document.querySelectorAll(fieldSelector).length === 1 ? fieldSelector : undefined;
  if (!control || !label) {
    if (isRequired) throw new Error(`ashby: cannot read required field "${label}"`);
    return undefined;
  }

  if (group) {
    if (!uniqueField || buttons.length !== 2 || new Set(buttons.map((button) => text(button.textContent).toLowerCase())).size !== 2) {
      throw new Error(`ashby: cannot address Yes/No group "${label}"`);
    }
    const selected = buttons.find((button) => button.matches('[aria-pressed="true"], [aria-checked="true"]'));
    return {
      id: fieldId ?? uniqueField, selector: uniqueField, label, required: isRequired, kind: "radio", control: "yes-no",
      options: buttons.map((button) => text(button.textContent)),
      ...(selected ? { currentValue: text(selected.textContent) } : {}),
    };
  }

  // Optional radio and checkbox groups (including surveys) have no fill action here.
  if (controls.length !== 1 || control.matches('input[type="radio"]')) {
    if (isRequired) throw new Error(`ashby: unsupported required field "${label}"`);
    return undefined;
  }
  const typeahead = control.matches('input[role="combobox"]');
  const selector = address(document, control) ?? (uniqueField && typeahead ? `${uniqueField} input[role="combobox"]` : undefined);
  if (!selector || document.querySelectorAll(selector).length !== 1) {
    throw new Error(`ashby: cannot address field "${label}"`);
  }
  const id = control.getAttribute("id") ?? fieldId ?? control.getAttribute("name") ?? selector;
  const base = { id, selector, label, required: isRequired };
  if (typeahead) {
    // Ashby closes the popup on selection and shows the chosen value in the input.
    // plan() always requires the option click before the engine verifies this value.
    const currentValue = control.getAttribute("value");
    return {
      ...base, kind: "select", control: "typeahead",
      ...(currentValue && control.getAttribute("aria-expanded") === "false" ? { currentValue } : {}),
    };
  }
  if (control.matches("select")) {
    const options = Array.from(control.querySelectorAll('option:not([disabled]):not([value=""])'));
    const selected = options.find((option) => option.hasAttribute("selected"));
    return {
      ...base, kind: "select", control: "native", options: options.map((option) => text(option.textContent)),
      ...(selected ? { currentValue: text(selected.textContent) } : {}),
    };
  }
  const type = control.getAttribute("type") ?? "";
  let kind: FormQuestion["kind"] = "text";
  if (control.matches("textarea")) kind = "textarea";
  else if (type === "number" || type === "email" || type === "tel" || type === "url" || type === "file") kind = type;
  else if (type === "checkbox") kind = CONSENT.test(label) ? "consent" : "checkbox";

  const currentValue = kind === "checkbox" || kind === "consent"
    ? (control.hasAttribute("checked") ? "checked" : "unchecked")
    : kind === "textarea" ? control.textContent : control.getAttribute("value");
  const maxLength = Number.parseInt(control.getAttribute("maxlength") ?? "", 10);
  return {
    ...base, kind, control: "native",
    ...(maxLength > 0 ? { format: { maxLength } } : {}),
    ...(currentValue && kind !== "file" ? { currentValue } : {}),
  };
}

function snapshot(html: string, url: string): FormSnapshot {
  const { document } = parseHTML(html);
  const base = { driverId: "ashby", url, questions: [], errors: [] };
  const fields = Array.from(document.querySelectorAll(FIELD)).filter(visible);
  const submit = Array.from(document.querySelectorAll(SUBMIT)).filter(visible);
  if (fields.length > 0) {
    const questions = fields.map((field) => questionFor(document, field)).filter((question) => question !== undefined);
    const errors = Array.from(document.querySelectorAll('.ashby-application-form-field-entry-error, [role="alert"]'))
      .filter(visible).map((el) => text(el.textContent)).filter(Boolean);
    return {
      ...base, state: "form", questions, errors,
      ...(submit.length === 1 ? { submit: { selector: address(document, submit[0]!) ?? SUBMIT } } : {}),
    };
  }
  const confirmation = Array.from(document.querySelectorAll("h1, h2, h3, [role=status]")).filter(visible)
    .map((el) => text(el.textContent))
    .find((heading) => /^(thank you for applying|thanks for applying|thank you for your application|application (submitted|received)|your application has been (submitted|received))\b/i.test(heading));
  if (confirmation && submit.length === 0) return { ...base, state: "confirmation", confirmationText: confirmation };
  throw new Error("ashby: no application form or confirmation found");
}

function plan(form: FormSnapshot, answers: ResolvedAnswer[]): FillAction[] {
  const actions: FillAction[] = [];
  for (const answer of answers) {
    const question = form.questions.find((field) => field.id === answer.question.id);
    if (!question) throw new Error("ashby: answer does not belong to this form");
    const { value } = answer;
    const { id: questionId, selector, kind, control, currentValue } = question;
    const target = { questionId, selector };
    if (control === "yes-no" || control === "typeahead") {
      if (control === "yes-no") {
        if (currentValue?.toLowerCase() === value.toLowerCase()) continue;
        actions.push({ ...target, type: "click-option", optionText: value, optionSelector: YES_NO });
      } else {
        actions.push({ ...target, type: "type", value });
        actions.push({
          questionId, type: "click-option", optionText: value, optionSelector: OPTION, typeaheadInput: selector,
          selector: '[role="listbox"]',
        });
      }
    } else if (kind === "file") actions.push({ ...target, type: "upload", fileRef: value });
    else if (kind === "checkbox" || kind === "consent") actions.push({ ...target, type: "check", checked: value === "checked" });
    else if (kind === "select") actions.push({ ...target, type: "select-native", optionText: value });
    else actions.push({ ...target, type: "type", value });
  }
  return actions;
}

export const ashbyDriver: AtsDriver = {
  id: "ashby",
  label: "Ashby",
  matches(url) {
    try {
      const parsed = new URL(url);
      return /^https?:$/.test(parsed.protocol) && parsed.hostname === "jobs.ashbyhq.com" &&
        /^\/[^/]+\/[^/]+(?:\/application)?\/?$/.test(parsed.pathname);
    } catch {
      return false;
    }
  },
  embeddedFormUrl(_html, url) {
    const parsed = new URL(url);
    if (!ashbyDriver.matches(url) || !/^\/[^/]+\/[^/]+\/?$/.test(parsed.pathname)) return undefined;
    parsed.pathname = parsed.pathname.replace(/\/$/, "") + "/application";
    return parsed.href;
  },
  snapshot,
  plan,
  reviewErrors(form, resume) {
    const expected = resume?.fileRef.split(/[/\\]/).at(-1);
    const badFileName = Boolean(expected && (/\.enc$/i.test(expected) || /\bgigradar-/i.test(expected)));
    return [
      ...(!form.submit ? ["ashby: no submit control found on the form"] : []),
      ...(badFileName ? ["ashby: refusing to submit with an encrypted or tool-prefixed resume filename"] : []),
    ];
  },
  submitAction(form) {
    return form.state === "form" && form.submit ? { type: "click", questionId: "", selector: form.submit.selector } : null;
  },
};
