import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormSnapshot } from "../types.js";

const FORM = "form#application-form";
const CARD = ".application-question";
const SUBMIT = `${FORM} #btn-submit`;
const FIELDS = 'input:not([type="hidden"], [type="button"], [type="submit"]), select, textarea';
const CONSENT = /\b(consent|privacy (policy|notice)|i agree|i acknowledge|i accept)\b/i;
const CONFIRMATION = /^(?:thanks? for applying|thank you for (?:your application|applying)|application submitted|your application has been (?:received|submitted)(?: successfully)?)[!.]?$/i;

function leverUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.origin === "https://jobs.lever.co" && !url.username && !url.password) return url;
  } catch {
    return undefined;
  }
}

function shown(element: Element): boolean {
  return !element.closest('[hidden], .hidden, [aria-hidden="true"], template, [style*="display:none"], [style*="display: none"], [style*="visibility:hidden"], [style*="visibility: hidden"]');
}

function clean(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function text(element: Element | null | undefined): string {
  return clean(element?.textContent).replace(/\s*[*✱]\s*$/, "").trimEnd();
}

function attribute(name: string, value: string): string {
  return `[${name}="${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
}

function fieldLabel(form: Element, field: Element): Element | null {
  return (field.id ? form.querySelector(`label${attribute("for", field.id)}`) : null) ?? field.closest("label");
}

function address(form: Element, field: Element): string | undefined {
  for (const key of ["id", "name", "data-qa"]) {
    const value = field.getAttribute(key);
    if (!value) continue;
    const selector = field.localName + attribute(key, value);
    const matches = Array.from(form.querySelectorAll(selector)).filter((candidate) => candidate.matches(FIELDS));
    if (matches.length === 1) {
      // Exclude hidden metadata inputs that share the name of a visible field.
      return `${FORM} ${selector}${field.localName === "input" ? ':not([type="hidden"])' : ""}`;
    }
  }
}

function readQuestions(form: Element): FormQuestion[] {
  const fields = Array.from(form.querySelectorAll(FIELDS)).filter((field) => {
    const card = field.closest(CARD);
    // Lever hides its file input behind an upload button. setInputFiles targets the input.
    return !field.matches(":disabled") && (shown(field) || (field.matches('input[type="file"]') && card && shown(card)));
  });
  const handled = new Set<Element>();
  const questions: FormQuestion[] = [];

  for (const field of fields) {
    if (handled.has(field)) continue;
    const card = field.closest(CARD);
    const heading = card?.querySelector(".application-label");
    const ownLabel = fieldLabel(form, field);
    const type = field.getAttribute("type") ?? "text";
    const label = text(heading ?? ownLabel) || clean(field.getAttribute("aria-label"));
    const required = field.matches('[required], [aria-required="true"]')
      || !!heading?.querySelector(".required") || /[*✱]\s*$/.test((heading ?? ownLabel)?.textContent ?? "")
      || !!field.closest(".required-field");
    const name = field.getAttribute("name");
    const group = card && (type === "radio" || (type === "checkbox" && card.querySelector(".multiple-select, [data-qa=checkboxes]")));
    if (group && card && name) {
      const memberSelector = `input${attribute("type", type)}${attribute("name", name)}`;
      const members = fields.filter((member) => member.closest(CARD) === card && member.matches(memberSelector));
      for (const member of members) handled.add(member);
      const selector = `${FORM} ${CARD}:has(${memberSelector})`;
      const choices = members.map((member) => {
        const option = fieldLabel(form, member);
        return { label: text(option?.querySelector(".application-answer-alternative") ?? option), checked: member.hasAttribute("checked") };
      });
      const options = choices.map((choice) => choice.label);
      if (!label || options.some((option) => !option) || new Set(options.map((o) => o.toLowerCase())).size !== options.length
        || form.querySelectorAll(`${CARD}:has(${memberSelector})`).length !== 1) {
        throw new Error("lever: ambiguous choice question");
      }
      questions.push({
        id: name, label, required: required || members.some((member) => member.hasAttribute("required")),
        kind: type === "radio" ? "radio" : "multiselect", control: "choices", selector, options,
        currentValue: choices.filter((choice) => choice.checked).map((choice) => choice.label).join("; "),
      });
      continue;
    }

    const selector = address(form, field);
    if (!selector || !label) {
      if (required || type === "radio") throw new Error("lever: cannot address a form question");
      continue;
    }
    const ownChoice = ownLabel?.querySelector(".application-answer-alternative");
    const base = { id: selector, label: type === "checkbox" && ownChoice ? text(ownChoice) : label, required, selector, control: "native" };
    if (field.localName === "select") {
      const options = Array.from(field.querySelectorAll("option")).filter(
        (option) => shown(option) && !option.matches(":disabled") && (option.getAttribute("value") ?? text(option)) !== "",
      );
      questions.push({ ...base, kind: field.hasAttribute("multiple") ? "multiselect" : "select", options: options.map(text),
        currentValue: options.filter((option) => option.hasAttribute("selected")).map(text).join("; ") });
    } else if (type === "checkbox") {
      questions.push({ ...base, kind: CONSENT.test(label) ? "consent" : "checkbox", currentValue: field.hasAttribute("checked") ? "checked" : "" });
    } else {
      const kind = field.localName === "textarea" ? "textarea"
        : type === "file" || type === "number" || type === "email" || type === "tel" || type === "url" ? type : "text";
      const maxLength = Number(field.getAttribute("maxlength") ?? 0);
      const digitsOnly = field.getAttribute("inputmode") === "numeric";
      questions.push({ ...base, kind,
        ...(maxLength > 0 || digitsOnly ? { format: { ...(maxLength > 0 ? { maxLength } : {}), ...(digitsOnly ? { digitsOnly } : {}) } } : {}),
        currentValue: kind === "textarea" ? field.textContent ?? "" : kind === "file" ? "" : field.getAttribute("value") ?? "",
      });
    }
  }
  return questions;
}

function hasChallenge(document: Document, url: string): boolean {
  return Array.from(document.querySelectorAll("iframe[src]")).some((frame) => {
    if (!shown(frame)) return false;
    try {
      const src = new URL(frame.getAttribute("src") ?? "", url);
      return /(^|\.)hcaptcha\.com$/i.test(src.hostname)
        && (/\bframe=challenge\b/i.test(src.hash) || /\bchallenge\b/i.test(frame.getAttribute("title") ?? ""));
    } catch {
      return false;
    }
  });
}

function snapshot(html: string, url: string, listingUrl = url): FormSnapshot {
  const page = leverUrl(url);
  const listing = leverUrl(listingUrl);
  const path = listing?.pathname.replace(/\/$/, "");
  const posting = path?.replace(/\/apply$/, "");
  const pagePath = page?.pathname.replace(/\/$/, "");
  if (!listing || !leverDriver.matches(listingUrl) || (pagePath !== path && pagePath !== `${posting}/thanks`)) {
    throw new Error("lever: unexpected application URL");
  }
  const { document } = parseHTML(html);
  const base = { driverId: "lever", url, questions: [], errors: [] };
  if (hasChallenge(document, url)) return { ...base, state: "human-verification", humanVerification: { kind: "hcaptcha" } };

  const form = document.querySelector(FORM);
  if (form && shown(form) && pagePath === path) {
    const submit = document.querySelector(SUBMIT);
    const errors = Array.from(form.querySelectorAll('[role="alert"], .application-error, .application-field-error'))
      .filter(shown).map((element) => clean(element.textContent)).filter(Boolean);
    return { ...base, state: "form", questions: readQuestions(form), errors: [...new Set(errors)],
      ...(submit && shown(submit) ? { submit: { selector: SUBMIT } } : {}) };
  }

  const confirmation = Array.from(document.querySelectorAll('.confirmation-message h3, [data-qa="msg-submit-success"]'))
    .find((element) => shown(element) && CONFIRMATION.test(clean(element.textContent)));
  if (!form && confirmation) return { ...base, state: "confirmation", confirmationText: clean(confirmation.textContent) };
  throw new Error("lever: application form or confirmation was not recognised");
}

export const leverDriver: AtsDriver = {
  id: "lever",
  label: "Lever",
  matches(value) {
    const url = leverUrl(value);
    return !!url && /^\/[^/]+\/[^/]+\/apply\/?$/.test(url.pathname);
  },
  snapshot,
  plan(_snapshot, answers) {
    const actions: FillAction[] = [];
    for (const { question, value, values } of answers) {
      const { id: questionId, selector, kind } = question;
      if (question.control === "choices") {
        const wanted = values ?? [value];
        const current = (question.currentValue ?? "").split("; ").filter(Boolean);
        const changes = wanted.filter((option) => !current.includes(option));
        if (kind === "multiselect") changes.push(...current.filter((option) => !wanted.includes(option)));
        for (const optionText of changes) actions.push({ type: "click-option", questionId, selector, optionText, optionSelector: "label" });
      } else if (kind === "file") {
        actions.push({ type: "upload", questionId, selector, fileRef: value });
      } else if (kind === "select" || kind === "multiselect") {
        if (values && values.length > 1) throw new Error("lever: cannot fill a native select with several answers");
        actions.push({ type: "select-native", questionId, selector, optionText: value });
      } else if (kind === "checkbox" || kind === "consent") {
        actions.push({ type: "check", questionId, selector, checked: value === "checked" });
      } else {
        actions.push({ type: "type", questionId, selector, value });
      }
    }
    return actions;
  },
  reviewErrors(form, resume) {
    const expected = resume?.fileRef.split(/[/\\]/).at(-1);
    const badFileName = Boolean(expected && (/\.enc$/i.test(expected) || /\bgigradar-/i.test(expected)));
    return [
      ...(!form.submit ? ["lever: no submit control found on the form"] : []),
      ...(badFileName ? ["lever: refusing to submit with an encrypted or tool-prefixed resume filename"] : []),
    ];
  },
  submitAction(form) {
    return form.state === "form" && form.submit ? { type: "click", questionId: "", selector: form.submit.selector } : null;
  },
};
