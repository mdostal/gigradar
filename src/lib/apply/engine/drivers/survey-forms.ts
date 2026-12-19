// Survey-tool application forms (PANT-3128): Fillout, Typeform and Tally.
// Pure: HTML in, data out; it never touches a browser or the network.
//
// Fractional boards often send applicants to a survey-tool form instead of
// an ATS. These forms show one question (or a few) per screen, use custom
// choice widgets (role="radio" / role="checkbox" buttons, comboboxes) and
// upload files through their own widget. Each tool has its own screen reader
// (where its questions, titles, errors, buttons and upload widget sit, read
// from pages captured from the tools' own public template forms, see
// __fixtures__/fillout, typeform and tally); the controls inside a question
// are read, and planned, the same way for all three.
//
// What holds for every tool:
// - A screen is walked with the form's own Next/OK button (`advance`) and
//   never with a Skip control, so a required question is answered (or the
//   run stops as needs-answer) before the form moves on.
// - A question the reader does not understand makes the snapshot throw, so
//   the engine stops instead of guessing.
// - A file question carries the upload widget's state (`uploadState`); the
//   engine waits for "uploaded" and stops as needs-human when it never comes.
// - The final screen's Submit is planned only through the engine's
//   decideSubmit (the owner's submit policy); success is only the form's own
//   thank-you screen.
import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormQuestionKind, FormSnapshot, ResolvedAnswer } from "../types.js";
import { byId, clean, detectChallenge, isHidden, quote, readLabel, visible } from "./form-dom.js";

/** What a tool's reader finds on the current screen. */
interface Screen {
  /** The tool's own thank-you screen is showing: its text, or "" when it shows none. */
  thanks?: string;
  questions: FormQuestion[];
  errors: string[];
  /** The form's own Next/OK/Start button. */
  advance?: Element;
  /** The form's own Submit button. */
  submit?: Element;
  step?: string;
  /** Text that may say the form is closed (headings and notices). */
  notices: string[];
  /** Per question id: the heading of the screen section it sits under ("Reference 1:"). */
  sections?: Record<string, string>;
}

export interface SurveyToolSpec {
  id: "fillout" | "typeform" | "tally";
  label: string;
  /** A direct form URL (https only; checked by the caller). */
  formUrl(url: URL): boolean;
  /** Attributes an embed snippet puts on the host page, and the form URL each value points at (undefined: not a form). */
  embedAttributes: Record<string, (value: string) => string | undefined>;
  read(document: Document, snapshot: SurveySnapshot): Screen;
}

/** Button texts that move to the next screen; a trailing arrow ("Next →") is decoration. */
const NEXT = /^(?:next|ok|continue|start|begin|let's go|let’s go)$/i;
const ARROWS = /[\s→›»✓✔]+$/u;
/** A control that moves past a question without answering it. Never planned. */
const SKIP = /\bskip\b/i;
const CLOSED = /\b(?:no longer accepting (?:responses|applications|submissions)|form (?:is|has been) closed|(?:this )?form is no longer available|closed for (?:new )?(?:responses|submissions))\b/i;
const CONSENT = /\b(?:i agree|i consent|i acknowledge|terms|privacy policy|consent to)\b/i;
const MARKETING = /\b(?:newsletter|marketing|promotional|product updates|special offers|from our partners)\b/i;
const FORM_ID = /^[A-Za-z0-9_-]{1,64}$/;

function httpsUrl(value: string, base?: string): URL | undefined {
  try {
    const url = new URL(value, base);
    return url.protocol === "https:" && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

const BLOCK_TAGS = new Set(["div", "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "br", "section", "article", "header", "footer"]);

/** The element's visible text, leaving out key hints and other aria-hidden parts. */
function shownText(el: Element): string {
  let text = "";
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) text += child.textContent ?? "";
      else if (child.nodeType === 1 && (child as Element).getAttribute("aria-hidden") !== "true" && (child as Element).localName !== "svg") {
        // Block elements read as separate words: "submitted." + "We will" is not "submitted.We will".
        const block = BLOCK_TAGS.has((child as Element).localName);
        if (block) text += " ";
        walk(child);
        if (block) text += " ";
      }
    }
  };
  walk(el);
  return clean(text);
}

/** A unique selector: by id when the element has a usable one, otherwise its path from the nearest ancestor that has. */
function selectorFor(el: Element): string {
  if (el.id && !/[\x00-\x1f"\\]/.test(el.id) && el.ownerDocument.querySelectorAll(byId(el.id)).length === 1) return byId(el.id);
  const parent = el.parentElement;
  if (!parent) return el.localName;
  return `${selectorFor(parent)} > ${el.localName}:nth-child(${Array.from(parent.children).indexOf(el) + 1})`;
}

/** A question title as readLabel reads it, leaving out the number and key hints a tool hides from screen readers. */
function readTitle(el: Element | null | undefined): { text: string; required: boolean } {
  if (!el) return readLabel(el);
  const copy = el.cloneNode(true) as Element;
  for (const hidden of Array.from(copy.querySelectorAll('[aria-hidden="true"]'))) hidden.remove();
  return readLabel(copy);
}

/** An option's text: what labels it (aria-labelledby, then <label for>), else its own visible text. */
function optionText(document: Document, el: Element): string {
  const ids = clean(el.getAttribute("aria-labelledby")).split(" ").filter(Boolean);
  const labelled = ids.map((id) => document.querySelector(byId(id))).filter((l): l is Element => l !== null);
  if (labelled.length > 0) return clean(labelled.map(shownText).join(" "));
  const forLabel = el.id ? Array.from(document.querySelectorAll("label")).find((l) => l.getAttribute("for") === el.id) : undefined;
  return clean((forLabel ? shownText(forLabel) : shownText(el)) || el.getAttribute("value"));
}

function enabled(el: Element): boolean {
  return !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true";
}

function buttonText(el: Element): string {
  return clean(shownText(el).replace(ARROWS, ""));
}

export interface SurveySnapshot extends FormSnapshot {
  /** Per question: the selector of each option by its visible text, for custom and native choices. */
  optionSelectors?: Record<string, Record<string, string>>;
  /** Per multiselect question: the option texts currently ticked. */
  ticked?: Record<string, string[]>;
}

interface QuestionSource {
  where: string;
  id: string;
  title: { text: string; required: boolean };
  /** The question's own element (container of its controls). */
  root: Element;
  /** The question's selector; defaults to the control's own. */
  selector?: string;
  /** Controls inside root that are not the answer (a phone field's country picker). */
  ignore?: string;
  /** The upload widget's state, for a file question. */
  upload?: (file: Element) => { state: NonNullable<FormQuestion["uploadState"]>; file?: string; error?: string };
}

/** One question from its controls: a file widget, a set of choices, a combobox, or one native field. */
function readQuestion(document: Document, snapshot: SurveySnapshot, source: QuestionSource): FormQuestion {
  const { where, id: qid, title, root } = source;
  if (!title.text) throw new Error(`${where} "${qid}" has no label`);
  const ignored = (el: Element) => source.ignore !== undefined && el.matches(source.ignore);
  const natives = Array.from(root.querySelectorAll('input:not([type="hidden"]), textarea, select')).filter((el) => !ignored(el));
  const shownNatives = natives.filter((el) => !isHidden(el) && el.getAttribute("role") !== "combobox");
  const required = title.required || natives.some((el) => el.hasAttribute("required") || el.getAttribute("aria-required") === "true")
    || visible(root, '[role="radiogroup"], [role="group"], fieldset').some((el) => el.getAttribute("aria-required") === "true");
  const base = { id: qid, label: title.text, required, selector: source.selector ?? "" };

  const file = natives.find((el) => el.getAttribute("type") === "file");
  if (file) {
    if (!source.upload) throw new Error(`${where} "${qid}": a file input outside the tool's upload widget`);
    const upload = source.upload(file);
    if (upload.error) snapshot.errors.push(`${title.text}: ${upload.error}`);
    const selector = file.id && document.querySelectorAll(byId(file.id)).length === 1 ? byId(file.id) : source.selector;
    if (!selector) throw new Error(`${where} "${qid}": file input without a unique selector`);
    return {
      ...base, kind: "file", control: "upload-widget", selector, uploadState: upload.state,
      ...(upload.state === "uploaded" && upload.file ? { currentValue: upload.file } : {}),
    };
  }

  const customChoices = visible(root, '[role="radio"]');
  const customTicks = visible(root, '[role="checkbox"]');
  const nativeRadios = shownNatives.filter((el) => el.getAttribute("type") === "radio");
  const nativeTicks = shownNatives.filter((el) => el.getAttribute("type") === "checkbox");
  const choiceSets: [Element[], (el: Element) => boolean][] = [
    [customChoices, (el) => el.getAttribute("aria-checked") === "true"],
    [nativeRadios, (el) => el.hasAttribute("checked")],
    [customTicks, (el) => el.getAttribute("aria-checked") === "true"],
    [nativeTicks, (el) => el.hasAttribute("checked")],
  ];
  const sets = choiceSets.filter(([els]) => els.length > 0);
  if (sets.length > 1) throw new Error(`${where} "${qid}" mixes choice widgets`);
  const [set] = sets;
  if (set) {
    const [els, on] = set;
    const tick = els === customTicks || els === nativeTicks;
    const native = els === nativeRadios || els === nativeTicks;
    const options = els.map((el) => optionText(document, el));
    if (options.some((o) => !o) || new Set(options).size !== options.length) throw new Error(`${where} "${qid}": options without distinct text`);
    snapshot.optionSelectors ??= {};
    snapshot.optionSelectors[qid] = Object.fromEntries(els.map((el, i) => [options[i] as string, selectorFor(el)]));
    const chosen = els.filter(on).map((el) => optionText(document, el));
    const control = native ? "native" : "aria";
    const selector = source.selector || selectorFor(root);
    if (tick && els.length === 1) {
      // One box: a yes/no tick, or a consent when it reads like one.
      const kind: FormQuestionKind = CONSENT.test(title.text) || CONSENT.test(options[0] ?? "") || MARKETING.test(title.text) ? "consent" : "checkbox";
      const label = kind === "consent" && options[0] && options[0] !== title.text ? `${title.text} ${options[0]}` : title.text;
      return { ...base, label, kind, control, selector: snapshot.optionSelectors[qid][options[0] as string] as string, currentValue: chosen.length ? "checked" : "unchecked" };
    }
    if (tick) {
      snapshot.ticked ??= {};
      snapshot.ticked[qid] = chosen;
      return { ...base, selector, kind: "multiselect", control, options, currentValue: chosen.join("; ") };
    }
    return { ...base, selector, kind: "radio", control, options, currentValue: chosen[0] ?? "" };
  }

  // A combobox that opens a list (react-select); one that opens a date picker is a date field.
  const combobox = natives.find((el) => el.getAttribute("role") === "combobox" && el.getAttribute("aria-haspopup") !== "dialog");
  if (combobox) {
    const listbox = visible(document, '[role="listbox"]').find((lb) => root.contains(lb) || lb.id === combobox.getAttribute("aria-controls"));
    const options = listbox ? visible(listbox, '[role="option"]').map(shownText) : undefined;
    const chosen = combobox.parentElement ? visible(combobox.parentElement.parentElement ?? combobox.parentElement, '[class*="singleValue"]')[0] : undefined;
    return {
      ...base, kind: "select", control: "combobox", selector: selectorFor(combobox),
      optionsSelector: '[role="listbox"]', ...(options ? { options } : {}),
      currentValue: chosen ? shownText(chosen) : clean(combobox.getAttribute("value")),
    };
  }

  const fields = natives.filter((el) => !isHidden(el));
  if (fields.length !== 1 || !fields[0]) throw new Error(`${where} "${qid}": unsupported widget`);
  const input = fields[0];
  const inputSelector = selectorFor(input);
  if (input.localName === "select") {
    const opts = Array.from(input.querySelectorAll("option")).filter((o) => clean(o.getAttribute("value") ?? o.textContent) !== "");
    const selected = opts.find((o) => o.hasAttribute("selected"));
    return { ...base, kind: "select", control: "native", selector: inputSelector, options: opts.map((o) => clean(o.textContent)), currentValue: selected ? clean(selected.textContent) : "" };
  }
  const limit = input.getAttribute("maxlength");
  const format = limit && /^\d+$/.test(limit) ? { format: { maxLength: Number(limit) } } : {};
  if (input.localName === "textarea") return { ...base, kind: "textarea", control: "native", selector: inputSelector, ...format, currentValue: input.textContent ?? "" };
  const type = (input.getAttribute("type") ?? "text").toLowerCase();
  // Typeform names its text input "short_text"; Tally's number field is a decimal text input; its date field opens a picker.
  const kinds: Record<string, FormQuestionKind> = { text: "text", short_text: "text", email: "email", tel: "tel", url: "url", number: "number", date: "date", month: "month" };
  const kind: FormQuestionKind | undefined = input.getAttribute("role") === "combobox" ? "date"
    : input.getAttribute("inputmode") === "decimal" ? "number" : kinds[type];
  if (!kind) throw new Error(`${where} "${qid}": unsupported input type "${type}"`);
  return { ...base, kind, control: "native", selector: inputSelector, ...format, currentValue: input.getAttribute("value") ?? "" };
}

/** Sorts a screen's buttons: Next-like text advances; on a screen with questions, the one other button submits. */
function sortButtons(where: string, buttons: Element[], hasQuestions: boolean): Pick<Screen, "advance" | "submit"> {
  const usable = buttons.filter((el) => enabled(el) && !SKIP.test(buttonText(el)));
  const next = usable.filter((el) => NEXT.test(buttonText(el)));
  const other = usable.filter((el) => !next.includes(el));
  if (next.length > 1 || other.length > 1 || (next.length > 0 && other.length > 0)) throw new Error(`${where}: more than one Next or Submit control on the screen`);
  if (next[0]) return { advance: next[0] };
  // A screen without questions moves on only through a Next-like button: anything else there is not ours to press.
  if (other[0] && hasQuestions) return { submit: other[0] };
  return {};
}

// --- Fillout ---------------------------------------------------------------
// The current page sits in #question-container: one div#widget-<id> per
// widget, a question being a [data-cy=widget-with-label] with its title in
// #<id>-label (a " *" span titled "Required question" marks it required) and
// its error in #<id>-error-sub-label (role=alert, faded out with opacity-0
// until shown). Widgets for later pages are preloaded, hidden, outside the
// container. Files go through FilePond: its list item's
// data-filepond-item-state says busy / processing-error / processing-complete.

const FILLOUT_HIDDEN_ALERT = /\bopacity-0\b/;

function filloutError(document: Document, qid: string, label: string): string | undefined {
  const alert = document.querySelector(byId(`${qid}-error-sub-label`));
  if (!alert || isHidden(alert) || FILLOUT_HIDDEN_ALERT.test(alert.getAttribute("class") ?? "")) return undefined;
  // The alert starts with the question for screen readers ("What's your name?:"); the message follows it.
  const copy = alert.cloneNode(true) as Element;
  copy.querySelector("span")?.remove();
  const message = shownText(copy);
  return message ? `${label}: ${message}` : undefined;
}

function filloutUpload(block: Element) {
  return (): ReturnType<NonNullable<QuestionSource["upload"]>> => {
    const items = Array.from(block.querySelectorAll("li[data-filepond-item-state]"));
    if (items.length === 0) return { state: "empty" };
    const states = items.map((li) => li.getAttribute("data-filepond-item-state") ?? "");
    const failed = items.find((li, i) => /error|invalid/.test(states[i] ?? ""));
    if (failed) {
      const status = block.querySelector('[role="status"]');
      return { state: "failed", error: (status && shownText(status)) || "the upload failed" };
    }
    if (states.every((s) => s.includes("processing-complete"))) {
      return { state: "uploaded", file: items.map((li) => clean(li.querySelector("legend")?.textContent)).join("; ") };
    }
    return { state: "uploading" };
  };
}

function readFillout(document: Document, snapshot: SurveySnapshot): Screen {
  const where = "Fillout: question";
  const thanks = visible(document, '[data-cy="thank-you-widget"]')[0];
  if (thanks) return { thanks: visible(thanks, "h1, h2, h3, p").map(shownText).find(Boolean) ?? "", questions: [], errors: [], notices: [] };

  const container = visible(document, "#question-container")[0];
  if (!container) return { questions: [], errors: [], notices: visible(document, "h1, h2, h3, p").map(shownText) };
  const widgets = visible(container, '[id^="widget-"]');
  const questions: FormQuestion[] = [];
  const errors: string[] = [];
  const sections: Record<string, string> = {};
  let section: string | undefined;
  for (const widget of widgets) {
    // A text widget between questions heads the ones after it.
    const text = widget.querySelector('[data-cy="text-widget"]');
    if (text && !isHidden(text)) section = shownText(text) || section;
    const block = widget.querySelector('[data-cy="widget-with-label"]');
    if (!block || isHidden(block)) continue;
    const qid = widget.id.slice("widget-".length);
    if (section) sections[qid] = section;
    if (!FORM_ID.test(qid)) throw new Error(`${where} without a usable id`);
    const title = readTitle(document.querySelector(byId(`${qid}-label`)));
    const error = filloutError(document, qid, title.text);
    if (error) errors.push(error);
    // A composite field (an address) holds one labelled input per part; each part is its own question.
    const parts = visible(block, '[data-cy="with-label"]');
    if (parts.length > 1) {
      parts.forEach((part, n) => {
        const control = part.querySelector("input:not([type=\"hidden\"]), textarea, select");
        const label = clean(control?.getAttribute("aria-label"));
        questions.push(readQuestion(document, snapshot, {
          where, id: `${qid}.${n + 1}`, root: part,
          title: { text: label, required: control?.getAttribute("aria-required") === "true" },
        }));
      });
      continue;
    }
    questions.push(readQuestion(document, snapshot, {
      where, id: qid, title, root: block,
      selector: `[id=${quote(widget.id)}]`,
      // The phone field's country picker keeps its default; the number is the answer.
      ignore: 'select[aria-label="Phone number country"]',
      upload: filloutUpload(block),
    }));
  }
  return {
    questions, errors, sections,
    ...sortButtons("Fillout", visible(container, 'button[data-cy="button-component"]'), questions.length > 0),
    // The page has no step number: its widgets name it.
    step: widgets.map((w) => w.id).join("+"),
    notices: visible(container, "h1, h2, h3, p").map(shownText),
  };
}

// --- Typeform --------------------------------------------------------------
// Every block is in the page; the current one has data-qa-focused="true".
// Its title is [data-qa~=block-title] (a "*" span labelled "This question is
// required." marks it required), its error [data-qa~=error-message-visible].
// It moves on with [data-qa~=ok-button-visible] (hidden while an error shows)
// or, on the last question, [data-qa~=submit-button]. The welcome screen is
// a block named "welcome-screen" with a start button. The thank-you screen
// is rendered up front inside a hidden [data-qa=animate] element.

function typeformUpload(block: Element) {
  return (file: Element): ReturnType<NonNullable<QuestionSource["upload"]>> => {
    const failed = file.id ? block.querySelector(byId(`${file.id}-upload-error`)) : null;
    if (failed && !isHidden(failed)) return { state: "failed", error: shownText(failed) };
    const remove = visible(block, 'button[aria-label^="Remove "]')[0];
    if (remove) return { state: "uploaded", file: clean(remove.getAttribute("aria-label")?.slice("Remove ".length)) };
    if (file.hasAttribute("disabled") || /\bUploading\b/.test(shownText(block))) return { state: "uploading" };
    return { state: "empty" };
  };
}

function readTypeform(document: Document, snapshot: SurveySnapshot): Screen {
  const where = "Typeform: question";
  const thanks = visible(document, '[data-qa~="thank-you-screen"]')[0];
  if (thanks) return { thanks: shownText(thanks), questions: [], errors: [], notices: [] };

  const focused = visible(document, '[data-qa-blockref][data-qa-focused="true"]');
  if (focused.length !== 1 || !focused[0]) return { questions: [], errors: [], notices: visible(document, "h1, h2, h3, p").map(shownText) };
  const block = focused[0];
  const qid = clean(block.getAttribute("data-qa-blockref"));
  if (qid === "welcome-screen") {
    const start = visible(block, '[data-qa~="start-button"]').filter(enabled);
    return { questions: [], errors: [], ...(start[0] ? { advance: start[0] } : {}), step: qid, notices: visible(block, "h1, h2, p").map(shownText) };
  }
  if (!FORM_ID.test(qid)) throw new Error(`${where} without a usable id`);
  const question = readQuestion(document, snapshot, {
    where, id: qid, root: block,
    title: readTitle(visible(block, '[data-qa~="block-title"]')[0]),
    selector: `[data-qa-blockref=${quote(qid)}]`,
    upload: typeformUpload(block),
  });
  const errors = visible(block, '[data-qa~="error-message-visible"]').map(shownText).filter(Boolean);
  const ok = visible(block, '[data-qa~="ok-button-visible"]').filter(enabled);
  const submit = visible(block, '[data-qa~="submit-button"]').filter(enabled);
  if (ok.length + submit.length > 1) throw new Error("Typeform: more than one Next or Submit control on the screen");
  return {
    questions: [question], errors,
    ...(ok[0] ? { advance: ok[0] } : {}),
    ...(submit[0] ? { submit: submit[0] } : {}),
    step: qid,
    notices: [],
  };
}

// --- Tally -----------------------------------------------------------------
// One <form> per page, with a <progress> saying "Page N of M" and flat
// [data-block-type] blocks: a TITLE block's h3#label_<id> titles the control
// labelled by it (aria-labelledby), choices sit in a fieldset labelled the
// same way. Required fields carry `required`. Errors are div#error_<id>
// (role=alert). One submit button reads "Next" or "Submit". After the last
// page a role=status region says "Form submitted" and the form shows the
// thank-you blocks without a button.

function tallyUpload(block: Element) {
  return (): ReturnType<NonNullable<QuestionSource["upload"]>> => {
    const failed = visible(block, '[role="alert"]').map(shownText).find(Boolean);
    if (failed) return { state: "failed", error: failed };
    if (/\bUploading\b/.test(shownText(block))) return { state: "uploading" };
    if (visible(block, 'button[aria-label="Delete"]').length > 0) {
      return { state: "uploaded", file: visible(block, "[title]").map((el) => clean(el.getAttribute("title"))).join("; ") };
    }
    return { state: "empty" };
  };
}

function readTally(document: Document, snapshot: SurveySnapshot): Screen {
  const where = "Tally: question";
  const form = visible(document, "form")[0];
  const statuses = visible(document, '[role="status"]').map(shownText);
  const buttons = form ? visible(form, 'button[type="submit"]') : [];
  if (!form || (statuses.some((s) => /^form submitted\b/i.test(s)) && buttons.length === 0)) {
    const heading = form ? visible(form, "h1, h2, h3").map(shownText).find(Boolean) : undefined;
    return form || statuses.length ? { thanks: heading ?? statuses.find(Boolean) ?? "", questions: [], errors: [], notices: [] }
      : { questions: [], errors: [], notices: visible(document, "h1, h2, h3, p").map(shownText) };
  }

  const titleOf = (control: Element) => {
    const labelId = clean(control.getAttribute("aria-labelledby"));
    const heading = labelId ? document.querySelector(byId(labelId)) : null;
    return heading ? readTitle(heading) : { text: clean(control.getAttribute("aria-label")), required: false };
  };
  const questions: FormQuestion[] = [];
  const errors: string[] = [];
  const controls = visible(form, 'fieldset[aria-labelledby], input:not([type="hidden"]), textarea, select')
    .filter((el) => el.localName === "fieldset" || !el.closest("fieldset"));
  for (const control of controls) {
    const labelId = clean(control.getAttribute("aria-labelledby"));
    const qid = control.localName === "fieldset" || control.getAttribute("type") === "file" ? labelId.replace(/^label_/, "") : control.id;
    if (!qid || !FORM_ID.test(qid)) throw new Error(`${where} without a usable id`);
    const title = titleOf(control);
    const block = control.closest("[data-block-type]");
    const question = readQuestion(document, snapshot, {
      where, id: qid, title,
      root: control.localName === "fieldset" ? control : block ?? control,
      selector: control.localName === "fieldset" ? `fieldset[aria-labelledby=${quote(labelId)}]`
        : control.getAttribute("type") === "file" ? `input[type="file"][aria-labelledby=${quote(labelId)}]` : selectorFor(control),
      ...(block && control.getAttribute("type") === "file" ? { upload: tallyUpload(block) } : {}),
    });
    questions.push(question);
    const error = document.querySelector(byId(`error_${qid}`));
    if (error && !isHidden(error) && shownText(error)) errors.push(`${question.label}: ${shownText(error)}`);
  }
  const progress = form.querySelector("progress");
  return {
    questions, errors,
    ...sortButtons("Tally", buttons, questions.length > 0),
    step: clean(progress?.getAttribute("aria-valuetext")) || questions.map((q) => q.id).join("+"),
    notices: visible(form, "h1, h2, h3, p").map(shownText),
  };
}

function snapshotFor(spec: SurveyToolSpec, html: string, url: string): SurveySnapshot {
  const page = httpsUrl(url);
  if (!page || !spec.formUrl(page)) throw new Error(`${spec.label}: not a ${spec.label} form URL`);
  const { document } = parseHTML(html);
  const snapshot: SurveySnapshot = { driverId: spec.id, url, state: "form", questions: [], errors: [] };
  const humanVerification = detectChallenge(document);
  if (humanVerification) return { ...snapshot, state: "human-verification", humanVerification };

  const screen = spec.read(document, snapshot);
  if (screen.thanks !== undefined) {
    return { ...snapshot, state: "confirmation", confirmationText: (screen.thanks || `${spec.label} thank-you screen`).slice(0, 200) };
  }
  if (screen.questions.length === 0 && screen.notices.some((t) => CLOSED.test(t))) return { ...snapshot, state: "closed" };

  snapshot.questions = screen.questions.map((q, _, all) => {
    // A label the screen repeats ("Full Name" under Reference 1 and again
    // under Reference 2) is not the applicant's own: answer it only from an
    // exact saved answer to the section's question, never from the profile.
    if (all.filter((other) => other.label === q.label).length < 2) return q;
    const heading = screen.sections?.[q.id];
    return { ...q, exactAnswerLabel: heading ? `${heading} ${q.label}` : "" };
  });
  snapshot.errors.push(...screen.errors);
  if (screen.step !== undefined) snapshot.step = screen.step;
  if (screen.submit) snapshot.submit = { selector: selectorFor(screen.submit) };
  else if (screen.advance) snapshot.advance = { selector: selectorFor(screen.advance) };
  // A tool can hide its button while an error shows: the errors are the answer then.
  else if (snapshot.errors.length === 0) {
    throw new Error(screen.questions.length === 0
      ? `${spec.label}: no question, Start button, thank-you screen or closed notice on the page`
      : `${spec.label}: the screen has no Next or Submit control`);
  }
  return snapshot;
}

function planFor(snapshot: SurveySnapshot, answers: ResolvedAnswer[]): FillAction[] {
  const actions: FillAction[] = [];
  for (const { question, value, values } of answers) {
    const questionId = question.id;
    const optionAt = (text: string): string => {
      const sel = snapshot.optionSelectors?.[questionId]?.[text];
      if (!sel) throw new Error(`no option "${text}" on "${question.label}"`);
      return sel;
    };
    switch (question.kind) {
      case "file":
        actions.push({ type: "upload", questionId, selector: question.selector, fileRef: value });
        break;
      case "radio":
        if (question.currentValue === value) break;
        actions.push(question.control === "native"
          ? { type: "check", questionId, selector: optionAt(value), checked: true }
          : { type: "click", questionId, selector: optionAt(value) });
        break;
      case "multiselect": {
        const want = new Set(values ?? value.split(";").map((v) => v.trim()).filter(Boolean));
        const have = new Set(snapshot.ticked?.[questionId] ?? []);
        for (const option of question.options ?? []) {
          if (want.has(option) === have.has(option)) continue;
          actions.push(question.control === "native"
            ? { type: "check", questionId, selector: optionAt(option), checked: want.has(option) }
            : { type: "click", questionId, selector: optionAt(option) });
        }
        break;
      }
      case "checkbox":
      case "consent":
        if (question.currentValue === value) break;
        actions.push(question.control === "native"
          ? { type: "check", questionId, selector: question.selector, checked: value === "checked" }
          : { type: "click", questionId, selector: question.selector });
        break;
      case "select":
        if (question.control === "combobox") {
          actions.push({ type: "click", questionId, selector: question.selector });
          actions.push({ type: "click-option", questionId, selector: '[role="listbox"]', optionSelector: '[role="option"]', optionText: value });
        } else {
          actions.push({ type: "select-native", questionId, selector: question.selector, optionText: value });
        }
        break;
      default:
        actions.push({ type: question.format?.digitsOnly ? "type-digits" : "type", questionId, selector: question.selector, value });
    }
  }
  return actions;
}

function embedFor(spec: SurveyToolSpec, html: string, base: string): string | undefined {
  const { document } = parseHTML(html);
  const found = new Set<string>();
  for (const frame of visible(document, "iframe[src]")) {
    const src = httpsUrl(frame.getAttribute("src") ?? "", base);
    if (src && spec.formUrl(src)) found.add(src.href);
  }
  for (const [attribute, toUrl] of Object.entries(spec.embedAttributes)) {
    for (const el of Array.from(document.querySelectorAll(`[${attribute}]`))) {
      const target = toUrl(clean(el.getAttribute(attribute)));
      const url = target ? httpsUrl(target) : undefined;
      if (url && spec.formUrl(url)) found.add(url.href);
    }
  }
  return found.size === 1 ? [...found][0] : undefined;
}

export function createSurveyFormDriver(spec: SurveyToolSpec): AtsDriver {
  const driver: AtsDriver = {
    id: spec.id,
    label: spec.label,
    matches(value, html) {
      const url = httpsUrl(value);
      if (!url) return false;
      if (spec.formUrl(url)) return true;
      return html !== undefined && embedFor(spec, html, value) !== undefined;
    },
    embeddedFormUrl(html, value) {
      const url = httpsUrl(value);
      if (!url || spec.formUrl(url)) return undefined;
      return embedFor(spec, html, value);
    },
    snapshot: (html, url) => snapshotFor(spec, html, url),
    plan: (snapshot, answers) => planFor(snapshot as SurveySnapshot, answers),
    declineConsent: (question) => MARKETING.test(question.label),
    reviewErrors(snapshot) {
      return snapshot.questions
        .filter((q) => q.kind === "file" && q.required && q.uploadState !== "uploaded")
        .map((q) => `"${q.label}": the form does not show the file as uploaded`);
    },
    submitAction: (snapshot) => (snapshot.submit ? { type: "click", questionId: "", selector: snapshot.submit.selector } : null),
  };
  return driver;
}

const pathId = (pattern: RegExp) => (url: URL) => pattern.test(url.pathname);
/** An embed attribute that holds a form id. */
const idTo = (prefix: string) => (id: string) => (FORM_ID.test(id) ? `${prefix}${id}` : undefined);

export const filloutDriver = createSurveyFormDriver({
  id: "fillout",
  label: "Fillout",
  formUrl: (url) => /^(?:[a-z0-9-]+\.)*fillout\.com$/i.test(url.hostname) && pathId(/^\/t\/[A-Za-z0-9_-]+\/?$/)(url),
  embedAttributes: { "data-fillout-id": idTo("https://forms.fillout.com/t/") },
  read: readFillout,
});

export const typeformDriver = createSurveyFormDriver({
  id: "typeform",
  label: "Typeform",
  formUrl: (url) => /^(?:[a-z0-9-]+\.)?typeform\.com$/i.test(url.hostname) && pathId(/^\/to\/[A-Za-z0-9_-]+\/?$/)(url),
  embedAttributes: {
    "data-tf-widget": idTo("https://form.typeform.com/to/"),
    "data-tf-live": idTo("https://form.typeform.com/to/"),
  },
  read: readTypeform,
});

export const tallyDriver = createSurveyFormDriver({
  id: "tally",
  label: "Tally",
  formUrl: (url) => /^tally\.so$/i.test(url.hostname) && pathId(/^\/(?:r|embed)\/[A-Za-z0-9_-]+\/?$/)(url),
  // The embed snippet's iframe carries the form URL in data-tally-src until Tally's script copies it to src.
  embedAttributes: { "data-tally-src": (value) => value },
  read: readTally,
});

export const SURVEY_FORM_DRIVERS: AtsDriver[] = [filloutDriver, typeformDriver, tallyDriver];
