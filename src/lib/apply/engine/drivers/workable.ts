import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormSnapshot, ResolvedAnswer } from "../types.js";
import { byId, clean, detectChallenge, isHidden, quote, readLabel, tagOf, visible } from "./form-dom.js";

const FORM = 'form[data-ui="application-form"]';
const SUBMIT = 'button[type="submit"], input[type="submit"], button:not([type])';
const GROUP = 'fieldset, [role="radiogroup"], [role="group"]';
const CONFIRMATION = /\b(thank you for applying|thanks for applying|(?:your )?application (?:has been )?(received|submitted|sent successfully))\b/i;
const CONSENT = /\b(consent|i agree|i acknowledge|i accept|i have read|privacy (policy|notice)|terms (of|and))\b/i;
const INPUT_KINDS = { date: "date", email: "email", tel: "tel", url: "url", number: "number", file: "file" } as const;

function labelFor(el: Element): ReturnType<typeof readLabel> {
  const document = el.ownerDocument;
  // Workable lists the actual question first, followed by the file-picker instruction.
  const ref = el.getAttribute("aria-labelledby")?.trim().split(/\s+/)[0];
  const id = el.getAttribute("id");
  const node = (ref ? document.getElementById(ref) : null)
    ?? (id ? document.querySelector(`label[for=${quote(id)}]`) : null)
    ?? el.closest("label")
    ?? (el.matches(GROUP) ? el.querySelector(":scope > legend") : null);
  const label = readLabel(node);
  return {
    text: label.text || clean(el.getAttribute("aria-label")),
    required: label.required || el.hasAttribute("required") || el.getAttribute("aria-required") === "true",
  };
}

function address(scope: Document | Element, el: Element): { id: string; selector: string } | undefined {
  const id = el.getAttribute("id");
  const name = el.getAttribute("name");
  const key = id || name;
  if (!key) return undefined;
  const selector = id ? byId(id) : `${FORM} ${tagOf(el)}[name=${quote(key)}]`;
  if (scope.querySelectorAll(selector).length === 1) return { id: key, selector };
  return undefined;
}

function active(el: Element): boolean {
  return !isHidden(el) && !el.hasAttribute("disabled") && !el.closest("fieldset[disabled]");
}

function baseQuestion(
  label: ReturnType<typeof readLabel>,
  where: ReturnType<typeof address>,
): Pick<FormQuestion, "id" | "label" | "required" | "selector"> | undefined {
  if (label.text && where) return { ...where, label: label.text, required: label.required };
  if (label.required) throw new Error(`workable: cannot read or address required question "${label.text}"`);
  return undefined;
}

function readQuestions(form: Element): FormQuestion[] {
  const document = form.ownerDocument;
  const controls = Array.from(form.querySelectorAll("input, textarea, select")).filter(active);
  const questions: FormQuestion[] = [];
  const seen = new Set<Element>();

  for (const el of controls) {
    const tag = tagOf(el);
    const type = (el.getAttribute("type") ?? "text").toLowerCase();
    if (seen.has(el) || ["hidden", "submit", "reset", "button", "image"].includes(type)) continue;
    const label = labelFor(el);
    const isCombobox = el.getAttribute("role") === "combobox";
    if (isCombobox && el.closest('[data-input-type="select"]')?.querySelector('input[aria-hidden="true"][required]')) {
      label.required = true;
    }
    const group = el.closest(GROUP);
    const name = el.getAttribute("name");

    if (type === "radio" || (type === "checkbox" && group && name)) {
      const members = controls.filter((option) => option.matches(`input[type="${type}"]`)
        && option.getAttribute("name") === name && option.closest(GROUP) === group);
      if (type === "radio" || members.length > 1) {
        members.forEach((option) => seen.add(option));
        const heading = group ? labelFor(group) : { text: "", required: false };
        heading.required ||= members.some((option) => labelFor(option).required);
        const explicitAddress = group ? address(document, group) : undefined;
        const firstId = el.getAttribute("id");
        const groupSelector = group && firstId ? `${FORM} :is(${GROUP}):has(${byId(firstId)})` : undefined;
        const where = explicitAddress ?? (firstId && groupSelector && document.querySelectorAll(groupSelector).length === 1
          ? { id: firstId, selector: groupSelector }
          : undefined);
        const base = baseQuestion(heading, where);
        if (!base) continue;
        const options = members.map((option) => labelFor(option).text);
        if (options.some((option) => !option) || new Set(options).size !== options.length) {
          throw new Error(`workable: ambiguous options for "${base.label}"`);
        }
        const currentValue = options.filter((_, index) => members[index]?.hasAttribute("checked")).join("; ");
        questions.push({
          ...base, kind: type === "radio" ? "radio" : "multiselect",
          control: "choice-group", options, currentValue,
        });
        continue;
      }
    }

    const base = baseQuestion(label, address(document, el));
    if (!base) continue;
    if (isCombobox) {
      const listId = el.getAttribute("aria-controls") || el.getAttribute("aria-owns");
      if (!listId) throw new Error(`workable: missing listbox for "${base.label}"`);
      const options = visible(document, `${byId(listId)} [role="option"]`).map((option) => clean(option.textContent));
      questions.push({
        ...base, kind: "select", control: "listbox", optionsSelector: byId(listId), currentValue: el.getAttribute("value") ?? "",
        ...(options.length ? { options } : {}),
      });
    } else if (tag === "select") {
      const options = Array.from(el.querySelectorAll("option")).filter((option) =>
        active(option) && (option.getAttribute("value") ?? clean(option.textContent)) !== "");
      questions.push({
        ...base, kind: el.hasAttribute("multiple") ? "multiselect" : "select", control: "native",
        options: options.map((option) => clean(option.textContent)),
        currentValue: options.filter((option) => option.hasAttribute("selected")).map((option) => clean(option.textContent)).join("; "),
      });
    } else if (type === "checkbox") {
      questions.push({
        ...base, kind: CONSENT.test(base.label) ? "consent" : "checkbox", control: "native",
        currentValue: el.hasAttribute("checked") ? "checked" : "",
      });
    } else {
      const kind = tag === "textarea" ? "textarea" : INPUT_KINDS[type as keyof typeof INPUT_KINDS] ?? "text";
      const maxLength = Number.parseInt(el.getAttribute("maxlength") ?? "", 10);
      questions.push({
        ...base, kind, control: "native",
        ...(maxLength >= 0 ? { format: { maxLength } } : {}),
        ...(kind !== "file" ? { currentValue: tag === "textarea" ? el.textContent ?? "" : el.getAttribute("value") ?? "" } : {}),
      });
    }
  }
  return questions;
}

function snapshot(html: string, url: string): FormSnapshot {
  const { document } = parseHTML(html);
  const base = { driverId: "workable", url, questions: [], errors: [] };
  const challenge = detectChallenge(document);
  if (challenge) return { ...base, state: "human-verification", humanVerification: challenge };

  const verification = visible(document, 'input[autocomplete="one-time-code"], [data-ui="cookie-consent"][aria-modal="true"]')[0];
  if (verification) {
    const humanVerification = verification.matches("input")
      ? { kind: "security-code" as const }
      : { kind: "other" as const, detail: "Workable cookie preferences dialog" };
    return { ...base, state: "human-verification", humanVerification };
  }

  const form = visible(document, FORM)[0];
  if (form) {
    const submit = visible(form, '[data-ui="apply-button"]')[0] ?? visible(form, SUBMIT)[0];
    const submitId = submit?.getAttribute("id");
    const submitControl = submit?.matches('[data-ui="apply-button"]') ? '[data-ui="apply-button"]' : `:is(${SUBMIT})`;
    const submitSelector = submitId ? byId(submitId) : `${FORM} ${submitControl}`;
    return {
      ...base,
      state: "form",
      questions: readQuestions(form),
      errors: visible(form, '[role="alert"], [data-ui="field-error"]').map((el) => clean(el.textContent)).filter(Boolean),
      ...(submit && document.querySelectorAll(submitSelector).length === 1 ? { submit: { selector: submitSelector } } : {}),
    };
  }

  const confirmation = visible(document, "h1, h2, [role=status]").map((el) => clean(el.textContent))
    .find((text) => CONFIRMATION.test(text));
  if (confirmation && !visible(document, '[data-ui="apply-button"], button[type="submit"], input[type="submit"]').length) return { ...base, state: "confirmation", confirmationText: confirmation.slice(0, 200) };
  throw new Error("workable: no application form, confirmation or verification prompt found");
}

function plan(snap: FormSnapshot, answers: ResolvedAnswer[]): FillAction[] {
  return answers.flatMap((answer): FillAction[] => {
    const question = snap.questions.find((q) => q.id === answer.question.id);
    if (!question) throw new Error(`workable: missing question "${answer.question.label}"`);
    const { id: questionId, selector, kind } = question;
    const target = { questionId, selector };
    const value = answer.value;
    if (question.optionsSelector) {
      return [
        { ...target, type: "click" },
        { questionId, selector: question.optionsSelector, type: "click-option", optionText: value },
      ];
    }
    if (question.control === "choice-group") {
      const selected = (question.currentValue ?? "").split("; ");
      return (answer.values ?? [value]).filter((option) => !selected.includes(option))
        .map((optionText) => ({ ...target, type: "click-option", optionText }));
    }
    if (kind === "file") return [{ ...target, type: "upload", fileRef: value }];
    if (kind === "checkbox" || kind === "consent") return [{ ...target, type: "check", checked: value === "checked" }];
    if (kind === "multiselect" && answer.values && answer.values.length > 1) {
      throw new Error(`workable: cannot choose several native options for "${question.label}"`);
    }
    if (kind === "select" || kind === "multiselect") return [{ ...target, type: "select-native", optionText: value }];
    return [{ ...target, type: "type", value }];
  });
}

export const workableDriver: AtsDriver = {
  id: "workable",
  label: "Workable",
  matches(url) {
    try {
      const { protocol, hostname, pathname } = new URL(url);
      return (protocol === "https:" || protocol === "http:") && hostname === "apply.workable.com"
        && /^\/(?:[^/]+\/)?j\/[^/]+\/apply\/?$/i.test(pathname);
    } catch {
      return false;
    }
  },
  snapshot,
  plan,
  reviewErrors(snap, resume) {
    const expected = resume?.fileRef.split(/[/\\]/).at(-1);
    const badFileName = Boolean(expected && (/\.enc$/i.test(expected) || /\bgigradar-/i.test(expected)));
    return [
      ...(!snap.submit ? ["workable: no submit control found on the form"] : []),
      ...(badFileName ? ["workable: refusing to submit with an encrypted or tool-prefixed resume filename"] : []),
    ];
  },
  submitAction(snap) {
    return snap.state === "form" && snap.submit ? { type: "click", questionId: "", selector: snap.submit.selector } : null;
  },
};
