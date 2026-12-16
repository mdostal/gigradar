// SmartRecruiters uses the same native and react-select controls as Greenhouse.
import { parseHTML } from "linkedom";
import { byId, detectChallenge, planFormControls, readErrors, readQuestions, visible } from "./greenhouse.js";
import type { AtsDriver, FormQuestion } from "../types.js";

const ID = "smartrecruiters";
const SUBMIT = 'button[type="submit"], input[type="submit"]';
const FINAL_SUBMIT = /^(?:submit(?: application)?|send application|apply now)$/i;
const DIALOG = 'dialog[open], [role="dialog"]';
const NUMERIC_UNIT = /\b(year|month|week|day|hour)s?\b/gi;
const DATE_LABEL = /\b(?:start|end|employment) date\b|\bdate (?:started|ended)\b/i;
const AMBIGUOUS_DATE_LABEL = /^(?:(?:start|end|employment) date|date (?:started|ended)|from|to)$/i;
const CONFIRMATION = /^(?:thank you for (?:your application|applying)|your application (?:has been|was) (?:submitted|received))(?:[.!]|$)/i;

function isSmartRecruiters(url: string, base?: string): boolean {
  try {
    const parsed = new URL(url, base);
    return ["https:", "http:"].includes(parsed.protocol) && parsed.hostname === "jobs.smartrecruiters.com";
  } catch {
    return false;
  }
}

function embeddedForms(document: Document, url: string): Element[] {
  return visible(document, "form").filter((form) => {
    const action = form.getAttribute("action");
    return form.closest(DIALOG) && action && isSmartRecruiters(action, url);
  });
}

function formatQuestion(question: FormQuestion, form: Element): FormQuestion {
  const control = form.querySelector(question.selector);
  const type = control?.getAttribute("type")?.toLowerCase();
  const digitsOnly = question.kind === "number" || question.format?.digitsOnly;
  const kind = type === "date" || type === "month" ? type : question.kind;
  const units = new Set(Array.from(question.label.matchAll(NUMERIC_UNIT), (match) => match[1]?.toLowerCase()));
  const numericUnit = units.size === 1 ? units.values().next().value : undefined;
  const numeric = digitsOnly ? {
    format: { ...question.format, digitsOnly: true, ...(numericUnit ? { numericUnit } : {}) },
    exactAnswerLabel: question.label,
  } : {};

  if (kind !== "date" && kind !== "month" && !DATE_LABEL.test(question.label)) return { ...question, ...numeric };
  const legend = control?.closest("fieldset")?.querySelector("legend")?.textContent?.trim();
  const exactAnswerLabel = legend ? `${legend}: ${question.label}` : question.label;

  // An unqualified date cannot identify a position. Leave the question visible
  // to the engine while preventing a bare "Start date" fact from being reused.
  return {
    ...question,
    ...numeric,
    kind,
    exactAnswerLabel: !legend && AMBIGUOUS_DATE_LABEL.test(question.label) ? "" : exactAnswerLabel,
  };
}

export const smartRecruitersDriver: AtsDriver = {
  id: ID,
  label: "SmartRecruiters",
  matches(url, html) {
    return isSmartRecruiters(url) || (html !== undefined && embeddedForms(parseHTML(html).document, url).length > 0);
  },
  snapshot(html, url) {
    const { document } = parseHTML(html);
    const base = { driverId: ID, url, questions: [], errors: [] };
    const verification = detectChallenge(document);
    if (verification) return { ...base, state: "human-verification", humanVerification: verification };

    const forms = isSmartRecruiters(url) ? visible(document, "form") : embeddedForms(document, url);
    const candidates = forms.filter((form) => visible(form, SUBMIT).length > 0);
    const dialogs = candidates.filter((form) => form.closest(DIALOG));
    const active = dialogs.length ? dialogs : candidates;
    if (active.length === 1) {
      const form = active[0]!;
      const buttons = visible(form, SUBMIT).filter((button) => {
        const label = button.getAttribute("aria-label") ?? button.getAttribute("value") ?? button.textContent ?? "";
        return FINAL_SUBMIT.test(label.trim());
      });
      const submitId = buttons.length === 1 ? buttons[0]?.getAttribute("id") : undefined;
      const formId = form.getAttribute("id");
      const selector = submitId ? byId(submitId) : formId && buttons.length === 1 && visible(form, SUBMIT).length === 1 ? `${byId(formId)} :is(${SUBMIT})` : undefined;
      const questions = readQuestions(document, form, ID).map((question) => formatQuestion(question, form));
      if (questions.length === 0) throw new Error("smartrecruiters: no readable application questions");
      return { ...base, state: "form", questions, errors: readErrors(document, questions), ...(selector ? { submit: { selector } } : {}) };
    }

    // Confirmation from an embedded flow must appear in the active dialog.
    const heading = visible(document, "h1, h2, h3, [role='status']").find((el) =>
      (isSmartRecruiters(url) || el.closest(DIALOG)) && CONFIRMATION.test(el.textContent?.trim() ?? ""),
    );
    if (forms.length === 0 && heading) return { ...base, state: "confirmation", confirmationText: heading.textContent?.trim() };
    throw new Error("smartrecruiters: no unambiguous application form or confirmation found");
  },
  plan(snapshot, answers) {
    return planFormControls(snapshot, answers).map((action) => {
      if (action.type !== "type" || !snapshot.questions.find((q) => q.id === action.questionId)?.format?.digitsOnly) return action;
      if (!/^\d+$/.test(action.value)) throw new Error("smartrecruiters: expected digits in numeric fill");
      return { ...action, type: "type-digits" };
    });
  },
  reviewErrors(snapshot, resume) {
    const expected = resume?.fileRef.split(/[/\\]/).at(-1);
    const badFileName = Boolean(expected && (/\.enc$/i.test(expected) || /\bgigradar-/i.test(expected)));
    return [
      ...(!snapshot.submit ? ["smartrecruiters: no submit control found on the form"] : []),
      ...(badFileName ? ["smartrecruiters: refusing to submit with an encrypted or tool-prefixed resume filename"] : []),
    ];
  },
  submitAction(snapshot) {
    if (snapshot.state !== "form" || !snapshot.submit) return null;
    return { type: "click", questionId: "", selector: snapshot.submit.selector };
  },
};
