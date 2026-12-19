// Survey-tool application forms (PANT-3128): Fillout, Typeform and Tally.
// Pure: HTML in, data out; it never touches a browser or the network.
//
// Fractional boards often send applicants to a survey-tool form instead of
// an ATS. These forms show one question (or a few) per screen, use custom
// choice widgets (role="radio" / role="checkbox" buttons, comboboxes) and
// upload files through their own widget. One spec-driven reader backs all
// three tools; a spec only says where a tool keeps its question blocks,
// titles and upload widget.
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
//
// NOT LIVE-VERIFIED: the markup read here is written against invented
// fixtures (__fixtures__/fillout, typeform, tally) that mirror what was seen
// by hand on 2026-12-19. Confirm the selectors against a live form before
// relying on them.
import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormQuestionKind, FormSnapshot, ResolvedAnswer } from "../types.js";
import { byId, clean, detectChallenge, isHidden, quote, readLabel, visible } from "./form-dom.js";

export interface SurveyToolSpec {
  id: "fillout" | "typeform" | "tally";
  label: string;
  /** A direct form URL (https only; checked by the caller). */
  formUrl(url: URL): boolean;
  /** Attributes an embed snippet puts on the host page, and the form URL each value points at (undefined: not a form). */
  embedAttributes: Record<string, (value: string) => string | undefined>;
  /** One question block on the current screen. */
  block: string;
  /** The attribute on a block that identifies its question. */
  idAttribute: string;
  /** The question's title inside a block. */
  title: string;
  /** The thank-you screen. */
  thanks: string;
  /** The upload widget's parts inside a file question's block. */
  upload: { uploading: string; uploaded: string; failed: string };
}

const NEXT = /^(?:next|ok|continue|start|begin|let's go|let’s go)$/i;
const SUBMIT = /^(?:submit|submit application|send|send application|apply)$/i;
/** A control that moves past a question without answering it. Never planned. */
const SKIP = /\bskip\b/i;
const THANKS = /\b(?:thank(?:s| you)\b|(?:response|application|submission) (?:has been |was )?(?:submitted|received|recorded))/i;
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
      else if (child.nodeType === 1 && (child as Element).getAttribute("aria-hidden") !== "true") {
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

function controlText(el: Element): string {
  return clean(el.getAttribute("aria-label") || shownText(el) || el.getAttribute("value"));
}

/** A question title as readLabel reads it, leaving out the number and key hints a tool hides from screen readers. */
function readTitle(el: Element | undefined): { text: string; required: boolean } {
  if (!el) return readLabel(el);
  const copy = el.cloneNode(true) as Element;
  for (const hidden of Array.from(copy.querySelectorAll('[aria-hidden="true"]'))) hidden.remove();
  return readLabel(copy);
}

function nativeLabel(document: Document, input: Element): string {
  const id = input.id;
  const forLabel = id ? Array.from(document.querySelectorAll("label")).find((l) => l.getAttribute("for") === id) : undefined;
  const label = forLabel ?? input.closest("label");
  return label ? shownText(label) : clean(input.getAttribute("aria-label"));
}

interface SurveySnapshot extends FormSnapshot {
  /** Per question: the selector of each option by its visible text, for custom and native choices. */
  optionSelectors?: Record<string, Record<string, string>>;
  /** Per multiselect question: the option texts currently ticked. */
  ticked?: Record<string, string[]>;
}

function readBlock(spec: SurveyToolSpec, document: Document, block: Element, snapshot: SurveySnapshot): FormQuestion {
  const where = `${spec.label}: question`;
  const qid = clean(block.getAttribute(spec.idAttribute));
  if (!qid || !FORM_ID.test(qid)) throw new Error(`${where} without a usable id`);
  const selector = `[${spec.idAttribute}=${quote(qid)}]`;
  if (document.querySelectorAll(selector).length !== 1) throw new Error(`${where} "${qid}" is not unique on the page`);

  const titleEl = visible(block, spec.title)[0];
  const natives = Array.from(block.querySelectorAll('input:not([type="hidden"]), textarea, select'));
  const shownNatives = natives.filter((el) => !isHidden(el) || el.getAttribute("type") === "file");
  let title = readTitle(titleEl);
  if (!title.text && shownNatives.length === 1 && shownNatives[0]) {
    title = readTitle(Array.from(document.querySelectorAll("label")).find((l) => l.getAttribute("for") === shownNatives[0]?.id));
  }
  const loneTick = visible(block, '[role="checkbox"]');
  if (!title.text && shownNatives.length === 0 && loneTick.length === 1 && loneTick[0]) {
    // A single tick box whose own text is the question ("Send me updates").
    title = { text: controlText(loneTick[0]), required: loneTick[0].getAttribute("aria-required") === "true" };
  }
  if (!title.text) throw new Error(`${where} "${qid}" has no label`);
  const required = title.required || block.getAttribute("aria-required") === "true" || block.hasAttribute("data-required")
    || shownNatives.some((el) => el.hasAttribute("required") || el.getAttribute("aria-required") === "true");
  const base = { id: qid, label: title.text, required, selector };

  const file = natives.find((el) => el.getAttribute("type") === "file");
  if (file) {
    if (!file.id || document.querySelectorAll(byId(file.id)).length !== 1) throw new Error(`${where} "${qid}": file input without a unique id`);
    const failed = visible(block, spec.upload.failed)[0];
    const done = visible(block, spec.upload.uploaded)[0];
    const uploadState: FormQuestion["uploadState"] = failed ? "failed"
      : visible(block, spec.upload.uploading).length > 0 ? "uploading"
      : done ? "uploaded" : "empty";
    if (failed) snapshot.errors.push(`${title.text}: ${shownText(failed)}`);
    return {
      ...base, kind: "file", control: "upload-widget", selector: byId(file.id), uploadState,
      ...(uploadState === "uploaded" && done ? { currentValue: shownText(done) } : {}),
    };
  }

  const customChoices = visible(block, '[role="radio"]');
  const customTicks = visible(block, '[role="checkbox"]');
  const nativeRadios = shownNatives.filter((el) => el.getAttribute("type") === "radio");
  const nativeTicks = shownNatives.filter((el) => el.getAttribute("type") === "checkbox");
  const choiceSets: [Element[], (el: Element) => string, (el: Element) => boolean][] = [
    [customChoices, controlText, (el) => el.getAttribute("aria-checked") === "true"],
    [nativeRadios, (el) => nativeLabel(document, el), (el) => el.hasAttribute("checked")],
    [customTicks, controlText, (el) => el.getAttribute("aria-checked") === "true"],
    [nativeTicks, (el) => nativeLabel(document, el), (el) => el.hasAttribute("checked")],
  ];
  const sets = choiceSets.filter(([els]) => els.length > 0);
  if (sets.length > 1) throw new Error(`${where} "${qid}" mixes choice widgets`);
  const [set] = sets;
  if (set) {
    const [els, text, on] = set;
    const tick = els === customTicks || els === nativeTicks;
    const native = els === nativeRadios || els === nativeTicks;
    const options = els.map(text);
    if (options.some((o) => !o) || new Set(options).size !== options.length) throw new Error(`${where} "${qid}": options without distinct text`);
    snapshot.optionSelectors ??= {};
    snapshot.optionSelectors[qid] = Object.fromEntries(els.map((el, i) => [options[i] as string, selectorFor(el)]));
    const chosen = els.filter(on).map(text);
    const control = native ? "native" : "aria";
    if (tick && els.length === 1) {
      // One box: a yes/no tick, or a consent when it reads like one.
      const kind: FormQuestionKind = CONSENT.test(title.text) || CONSENT.test(options[0] ?? "") || MARKETING.test(title.text) ? "consent" : "checkbox";
      const label = kind === "consent" && options[0] && options[0] !== title.text ? `${title.text} ${options[0]}` : title.text;
      return { ...base, label, kind, control, selector: snapshot.optionSelectors[qid][options[0] as string] as string, currentValue: chosen.length ? "checked" : "unchecked" };
    }
    if (tick) {
      snapshot.ticked ??= {};
      snapshot.ticked[qid] = chosen;
      return { ...base, kind: "multiselect", control, options, currentValue: chosen.join("; ") };
    }
    return { ...base, kind: "radio", control, options, currentValue: chosen[0] ?? "" };
  }

  const combobox = visible(block, '[role="combobox"]')[0];
  if (combobox) {
    const listbox = visible(document, '[role="listbox"]').find((lb) => block.contains(lb) || lb.id === combobox.getAttribute("aria-controls"));
    const options = listbox ? visible(listbox, '[role="option"]').map(shownText) : undefined;
    const value = combobox.matches("input") ? clean(combobox.getAttribute("value")) : shownText(combobox);
    const placeholder = clean(combobox.getAttribute("placeholder"));
    return {
      ...base, kind: "select", control: "combobox", selector: selectorFor(combobox),
      optionsSelector: '[role="listbox"]', ...(options ? { options } : {}),
      currentValue: value === placeholder ? "" : value,
    };
  }

  if (shownNatives.length !== 1 || !shownNatives[0]) throw new Error(`${where} "${qid}": unsupported widget`);
  const input = shownNatives[0];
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
  const kinds: Record<string, FormQuestionKind> = { text: "text", email: "email", tel: "tel", url: "url", number: "number", date: "date", month: "month" };
  const kind = kinds[type];
  if (!kind) throw new Error(`${where} "${qid}": unsupported input type "${type}"`);
  return { ...base, kind, control: "native", selector: inputSelector, ...format, currentValue: input.getAttribute("value") ?? "" };
}

function buttons(document: Document, pattern: RegExp): Element[] {
  return visible(document, 'button, [role="button"], input[type="submit"]')
    .filter((el) => !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true")
    .filter((el) => { const text = controlText(el); return pattern.test(text) && !SKIP.test(text); });
}

function snapshotFor(spec: SurveyToolSpec, html: string, url: string): SurveySnapshot {
  const page = httpsUrl(url);
  if (!page || !spec.formUrl(page)) throw new Error(`${spec.label}: not a ${spec.label} form URL`);
  const { document } = parseHTML(html);
  const snapshot: SurveySnapshot = { driverId: spec.id, url, state: "form", questions: [], errors: [] };
  const humanVerification = detectChallenge(document);
  if (humanVerification) return { ...snapshot, state: "human-verification", humanVerification };

  const blocks = visible(document, spec.block);
  const headings = visible(document, "h1, h2, h3, [role=status], [role=alert], p").map(shownText).filter(Boolean);
  if (blocks.length === 0) {
    const thanks = visible(document, spec.thanks)[0];
    const thanksText = thanks ? clean(shownText(thanks)) : headings.find((t) => THANKS.test(t));
    if (thanksText && buttons(document, SUBMIT).length === 0) return { ...snapshot, state: "confirmation", confirmationText: thanksText.slice(0, 200) };
    if (headings.some((t) => CLOSED.test(t))) return { ...snapshot, state: "closed" };
    const start = buttons(document, NEXT);
    if (start.length === 1 && start[0]) return { ...snapshot, step: "welcome", advance: { selector: selectorFor(start[0]) } };
    throw new Error(`${spec.label}: no question, Start button, thank-you screen or closed notice on the page`);
  }

  snapshot.questions = blocks.map((block) => readBlock(spec, document, block, snapshot));
  snapshot.step = snapshot.questions.map((q) => q.id).join("+");
  snapshot.errors.push(...visible(document, '[role="alert"]').map(shownText).filter(Boolean).filter((e) => !snapshot.errors.some((s) => s.endsWith(e))));

  const submit = buttons(document, SUBMIT);
  const next = buttons(document, NEXT);
  if (submit.length > 1 || next.length > 1) throw new Error(`${spec.label}: more than one Next or Submit control on the screen`);
  if (submit[0]) snapshot.submit = { selector: selectorFor(submit[0]) };
  else if (next[0]) snapshot.advance = { selector: selectorFor(next[0]) };
  else throw new Error(`${spec.label}: the screen has no Next or Submit control`);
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
  block: "[data-fillout-question]",
  idAttribute: "data-fillout-question",
  title: "[data-fillout-title], legend, h2, h3",
  thanks: "[data-fillout-ending]",
  upload: { uploading: '[role="progressbar"], [data-upload-status="uploading"]', uploaded: '[data-upload-status="uploaded"]', failed: '[data-upload-status="error"]' },
});

export const typeformDriver = createSurveyFormDriver({
  id: "typeform",
  label: "Typeform",
  formUrl: (url) => /^(?:[a-z0-9-]+\.)?typeform\.com$/i.test(url.hostname) && pathId(/^\/to\/[A-Za-z0-9_-]+\/?$/)(url),
  embedAttributes: {
    "data-tf-widget": idTo("https://form.typeform.com/to/"),
    "data-tf-live": idTo("https://form.typeform.com/to/"),
  },
  block: '[data-qa-blockref][data-qa-focused="true"]',
  idAttribute: "data-qa-blockref",
  title: '[data-qa="block-title"], h1, h2',
  thanks: '[data-qa="thank-you-screen-visible"]',
  upload: { uploading: '[role="progressbar"], [data-qa="file-upload-progress"]', uploaded: '[data-qa="uploaded-file-name"]', failed: '[data-qa="file-upload-error"]' },
});

export const tallyDriver = createSurveyFormDriver({
  id: "tally",
  label: "Tally",
  formUrl: (url) => /^tally\.so$/i.test(url.hostname) && pathId(/^\/(?:r|embed)\/[A-Za-z0-9_-]+\/?$/)(url),
  // The embed snippet's iframe carries the form URL in data-tally-src until Tally's script copies it to src.
  embedAttributes: { "data-tally-src": (value) => value },
  block: "[data-tally-block]",
  idAttribute: "data-tally-block",
  title: "[data-tally-title], legend, h3",
  thanks: "[data-tally-thanks]",
  upload: { uploading: '[role="progressbar"], [data-tally-upload="uploading"]', uploaded: '[data-tally-upload="uploaded"]', failed: '[data-tally-upload="error"]' },
});

export const SURVEY_FORM_DRIVERS: AtsDriver[] = [filloutDriver, typeformDriver, tallyDriver];
