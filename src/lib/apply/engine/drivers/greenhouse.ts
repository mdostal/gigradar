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
//
// Two rules for reading a page:
// - a required control is never silently dropped. If it cannot be labelled
//   or addressed, snapshot() throws and the attempt fails.
// - a page is a confirmation only when the form and every submit control
//   are gone, nothing asks for a person, and the confirmation is visible.
//
// The selectors below mirror Greenhouse's markup as hand-written fixtures
// record it. They still need one confirmation against a live page.
import { parseHTML } from "linkedom";
import type { AtsDriver, FillAction, FormQuestion, FormSnapshot, ResolvedAnswer } from "../types.js";

const DRIVER_ID = "greenhouse";

const HOSTS = /^(job-)?boards(\.eu)?\.greenhouse\.io$/i;
/** Hosts of other ATSs: a `gh_jid` parameter there does not make the page a Greenhouse form. */
const OTHER_ATS_HOSTS =
  /(^|\.)(lever\.co|ashbyhq\.com|workable\.com|myworkdayjobs\.com|workday\.com|smartrecruiters\.com|icims\.com|jobvite\.com|bamboohr\.com|breezy\.hr|recruitee\.com|teamtailor\.com|taleo\.net|successfactors\.com|linkedin\.com|indeed\.com)$/i;

const FORM_SELECTOR = "#application-form, #application_form";
const CONFIRMATION_SELECTOR = "#application_confirmation, #application-confirmation, .application-confirmation";
const CONFIRMATION_TEXT = /\b(thank you for applying|thanks for applying|your application has been (received|submitted))\b/i;
const CONFIRMATION_MAX = 200;
const SECURITY_CODE_SELECTOR = '[id^="security-input"], [id="security_code"], input[name="security_code"]';
const SUBMIT_SELECTOR = 'button[type="submit"], input[type="submit"]';
const CLOSED_TEXT = /\b(no longer (open|available|accepting applications)|job (you are looking for )?(is|was) not found|position has been (filled|closed)|this job is closed)\b/i;
const ALREADY_APPLIED_TEXT = /\byou('ve| have) already (applied|submitted an application)\b/i;
const RATE_LIMITED_TEXT = /\b(too many (requests|applications)|rate limit(ed)?|try again later)\b/i;
const CONSENT_TEXT = /\b(consent|i agree|i acknowledge|i accept|i have read|privacy (policy|notice)|terms (of|and))\b/i;
const HELP_CLASS = /(help|hint|description|tooltip|sr-only|visually-hidden)/i;
/** A required marker: an asterisk that ends a word or stands alone, not one inside a word. */
const REQUIRED_MARKER = /\*(?=\s|$)/;
const FIRST_SENTENCE = /^.*?[.!?](?=\s|$)/;

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

function clean(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function tagOf(el: Element): string {
  return el.tagName.toLowerCase();
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Attribute selectors, so ids and names with brackets ("question_7[]_1") need no CSS escaping. */
function byId(id: string): string {
  return `[id=${quote(id)}]`;
}

function byName(name: string): string {
  return `[name=${quote(name)}]`;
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

/** Not shown: the element or an ancestor is `hidden`, `aria-hidden`, styled away, or inside a <template>. */
function isHidden(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (cur.hasAttribute("hidden") || cur.getAttribute("aria-hidden") === "true" || tagOf(cur) === "template") return true;
    const style = (cur.getAttribute("style") ?? "").replace(/\s+/g, "").toLowerCase();
    if (style.includes("visibility:hidden") || style.includes("display:none")) return true;
  }
  return false;
}

export function visible(root: Document | Element, selector: string): Element[] {
  return Array.from(root.querySelectorAll(selector)).filter((el) => !isHidden(el));
}

/**
 * A label as the form shows it, and whether it marks the question required.
 * The text stops at the required marker ("*"), so help text after it is left
 * out; "(required)" is a marker too. Help-text children are skipped.
 */
function readLabel(el: Element | null | undefined): { text: string; required: boolean } {
  let text = "";
  let required = false;
  let done = false;

  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (done) return;
      if (child.nodeType === TEXT_NODE) {
        const raw = child.textContent ?? "";
        const at = raw.search(REQUIRED_MARKER);
        if (at < 0) {
          text += raw;
          continue;
        }
        required = true;
        const before = raw.slice(0, at);
        if (clean(text + before) === "") {
          // A leading marker ("* Email"): the label follows it.
          text += raw.slice(at + 1);
          continue;
        }
        text += before;
        done = true;
      } else if (child.nodeType === ELEMENT_NODE) {
        const element = child as Element;
        if (["input", "textarea", "select", "button", "svg", "script", "style"].includes(tagOf(element))) continue;
        if (clean(element.textContent) === "*") {
          required = true;
          if (clean(text) !== "") done = true;
          continue;
        }
        if (HELP_CLASS.test(element.getAttribute("class") ?? "") || element.hasAttribute("hidden")) continue;
        walk(element);
      }
    }
  };
  if (el) walk(el);

  let label = clean(text);
  if (/\(\s*required\s*\)/i.test(label)) {
    required = true;
    label = clean(label.replace(/\(\s*required\s*\)/gi, " "));
  }
  return { text: label, required };
}

export function detectChallenge(document: Document): FormSnapshot["humanVerification"] | undefined {
  for (const frame of visible(document, "iframe")) {
    const src = (frame.getAttribute("src") ?? "").toLowerCase();
    const title = (frame.getAttribute("title") ?? "").toLowerCase();
    // The reCAPTCHA badge ("anchor") frame is on every form; only the challenge ("bframe") frame needs a person.
    if (src.includes("recaptcha") && (src.includes("/bframe") || title.includes("challenge"))) return { kind: "recaptcha" };
    if (src.includes("hcaptcha.com") && (src.includes("challenge") || title.includes("challenge"))) return { kind: "hcaptcha" };
    if (src.includes("challenges.cloudflare.com")) return { kind: "cloudflare" };
  }
  return undefined;
}

function labelledBy(document: Document, el: Element): Element | null {
  const ref = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/)[0];
  return ref ? document.getElementById(ref) : null;
}

function labelFor(document: Document, form: Element, control: Element): Element | null {
  const id = control.getAttribute("id");
  if (id) {
    const label = Array.from(form.querySelectorAll("label")).find((l) => l.getAttribute("for") === id);
    if (label) return label;
  }
  const wrapping = ancestor(control, (e) => tagOf(e) === "label");
  if (wrapping) return wrapping;
  const own = labelledBy(document, control);
  if (own) return own;
  const group = ancestor(control, (e) => e.getAttribute("role") === "group" && e.hasAttribute("aria-labelledby"));
  return group ? labelledBy(document, group) : null;
}

/** How to find a control again: its id, or a name no other control in the form shares. */
function address(form: Element, control: Element): { key: string; selector: string } | undefined {
  const id = control.getAttribute("id");
  if (id) return { key: id, selector: byId(id) };
  const name = control.getAttribute("name");
  if (name && Array.from(form.querySelectorAll("input, textarea, select")).filter((c) => c.getAttribute("name") === name).length === 1) {
    return { key: name, selector: byName(name) };
  }
  return undefined;
}

function unaddressable(control: Element, label: string, why: string): Error {
  const type = control.getAttribute("type");
  const what = `${tagOf(control)}${type ? `[type=${type}]` : ""}`;
  return new Error(`cannot address required control (${what}${label ? ` "${label}"` : ""}): ${why}`);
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
  const label = readLabel(labelFor(document, form, input));
  const text = label.text || clean(input.getAttribute("aria-label"));
  const required = isRequired(input) || label.required;
  const id = input.getAttribute("id");
  if (!id || text === "") {
    // The option list is found by the input's id (react-select-<id>-listbox), so a name is not enough here.
    if (required) throw unaddressable(input, text, !id ? "the dropdown has no id" : "it has no label");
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

/** The element that groups a set of radios or checkboxes into one question, if any. */
function groupContainer(control: Element): Element | null {
  return ancestor(control, (e) => tagOf(e) === "fieldset" || ["radiogroup", "group"].includes(e.getAttribute("role") ?? ""));
}

function containerLabel(document: Document, container: Element): { text: string; required: boolean } {
  const legend = tagOf(container) === "fieldset" ? container.querySelector("legend") : null;
  const label = readLabel(legend ?? labelledBy(document, container));
  return { text: label.text || clean(container.getAttribute("aria-label")), required: label.required || container.getAttribute("aria-required") === "true" };
}

/** Several radios or checkboxes sharing a name: one question, answered by option text. */
function choiceGroupQuestion(document: Document, form: Element, container: Element | null, members: Element[]): FormQuestion | undefined {
  const first = members[0];
  if (!first) return undefined;
  const type = (first.getAttribute("type") ?? "").toLowerCase();
  const heading = container ? containerLabel(document, container) : { text: "", required: false };
  const options = members.map((m) => readLabel(labelFor(document, form, m)));
  const required = heading.required || members.some(isRequired);
  const give = (why: string): undefined => {
    if (required) throw unaddressable(first, heading.text, why);
    return undefined;
  };
  if (!container || heading.text === "") return give("the group has no question text");
  if (options.some((o) => o.text === "")) return give("an option has no label");

  const containerId = container.getAttribute("id");
  const firstId = first.getAttribute("id");
  const name = first.getAttribute("name");
  const tag = tagOf(container) === "fieldset" ? "fieldset" : `[role=${quote(container.getAttribute("role") ?? "group")}]`;
  const selector = containerId ? byId(containerId) : firstId ? `${tag}:has(${byId(firstId)})` : name ? `${tag}:has(${byName(name)})` : undefined;
  const id = containerId ?? firstId ?? name;
  if (!selector || !id) return give("the group has no id and its options have neither id nor name");

  const checked = members
    .map((m, i) => (m.hasAttribute("checked") ? (options[i]?.text ?? "") : ""))
    .filter((t) => t !== "")
    .join("; ");
  return {
    id,
    label: heading.text,
    kind: type === "radio" ? "radio" : "multiselect",
    required,
    options: options.map((o) => o.text),
    control: type === "radio" ? "radio-group" : "checkbox-group",
    selector,
    ...(checked !== "" ? { currentValue: checked } : {}),
  };
}

/** One checkbox (or a radio on its own) that is a question by itself: ticked or not. */
function loneTickQuestion(document: Document, form: Element, control: Element, container: Element | null, onlyOneInContainer: boolean): FormQuestion | undefined {
  const own = readLabel(labelFor(document, form, control));
  // A fieldset holding just this one box is its question; one holding several unrelated boxes is only a section title.
  const heading = container && onlyOneInContainer ? containerLabel(document, container) : { text: "", required: false };
  const ownText = own.text || clean(control.getAttribute("aria-label"));
  const text = heading.text && ownText && heading.text !== ownText ? `${heading.text} ${ownText}` : ownText || heading.text;
  const required = isRequired(control) || own.required || heading.required;
  const where = address(form, control);
  if (text === "" || !where) {
    if (required) throw unaddressable(control, text, text === "" ? "it has no label" : "it has neither an id nor a unique name");
    return undefined;
  }
  return {
    id: where.key,
    label: text,
    kind: CONSENT_TEXT.test(text) ? "consent" : "checkbox",
    required,
    control: "native",
    selector: where.selector,
    ...(control.hasAttribute("checked") ? { currentValue: "checked" } : {}),
  };
}

export function readQuestions(document: Document, form: Element): FormQuestion[] {
  const questions: FormQuestion[] = [];
  const handled = new Set<Element>();

  for (const control of Array.from(form.querySelectorAll("input, textarea, select"))) {
    if (handled.has(control)) continue;
    const tag = tagOf(control);
    const type = (control.getAttribute("type") ?? (tag === "input" ? "text" : "")).toLowerCase();
    if (["hidden", "submit", "button", "reset", "image"].includes(type)) continue;
    if (control.hasAttribute("disabled") || isHidden(control)) continue;
    if (control.matches(SECURITY_CODE_SELECTOR)) continue;

    const selectControl = ancestor(control, (e) => hasClass(e, "select__control"));
    if (selectControl) {
      if (control.getAttribute("role") !== "combobox") continue;
      const question = reactSelectQuestion(document, form, control, selectControl);
      if (question) questions.push(question);
      continue;
    }

    if (type === "checkbox" || type === "radio") {
      const container = groupContainer(control);
      const sameType = Array.from((container ?? form).querySelectorAll(`input[type="${type}"]`)).filter(
        (c) => !c.hasAttribute("disabled") && !isHidden(c) && groupContainer(c) === container,
      );
      const name = control.getAttribute("name");
      // Boxes that share a name are one question; boxes with different names are separate questions even inside one fieldset.
      const named = name ? sameType.filter((c) => c.getAttribute("name") === name) : [];
      const nameless = sameType.filter((c) => !c.getAttribute("name"));
      const group = named.length > 1 ? named : !name && container && nameless.length > 1 && nameless.length === sameType.length ? nameless : undefined;
      if (group) {
        for (const member of group) handled.add(member);
        const question = choiceGroupQuestion(document, form, container, group);
        if (question) questions.push(question);
      } else {
        handled.add(control);
        const question = loneTickQuestion(document, form, control, container, sameType.length === 1);
        if (question) questions.push(question);
      }
      continue;
    }

    const label = readLabel(labelFor(document, form, control));
    const text = label.text || clean(control.getAttribute("aria-label"));
    const required = isRequired(control) || label.required;
    const where = address(form, control);
    if (text === "" || !where) {
      if (required) throw unaddressable(control, text, text === "" ? "it has no label" : "it has neither an id nor a unique name");
      continue;
    }
    const base = { id: where.key, label: text, required, control: "native", selector: where.selector };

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
  for (const el of visible(document, '[id$="-error"], .helper-text--error, [role="alert"]')) {
    const text = clean(el.textContent);
    if (text === "") continue;
    const fieldId = (el.getAttribute("id") ?? "").replace(/-error$/, "");
    const question = fieldId ? questions.find((q) => q.id === fieldId) : undefined;
    const line = question ? `${question.label}: ${text}` : text;
    if (!errors.includes(line)) errors.push(line);
  }
  return errors;
}

/** The confirmation's heading, or its first sentence: enough to prove it, not the whole page. */
function confirmationText(container: Element): string {
  const heading = visible(container, "h1, h2, h3")
    .map((h) => clean(h.textContent))
    .find((t) => t !== "");
  const all = clean(container.textContent);
  const text = heading ?? all.match(FIRST_SENTENCE)?.[0] ?? all;
  return text.slice(0, CONFIRMATION_MAX);
}

function readConfirmation(document: Document): string | undefined {
  // A page that still offers something to submit has not confirmed anything.
  if (visible(document, SUBMIT_SELECTOR).length > 0) return undefined;
  const container = visible(document, CONFIRMATION_SELECTOR).find((el) => clean(el.textContent) !== "");
  if (container) return confirmationText(container);
  const heading = visible(document, "h1, h2").find((h) => CONFIRMATION_TEXT.test(clean(h.textContent)));
  return heading ? clean(heading.textContent).slice(0, CONFIRMATION_MAX) : undefined;
}

function greenhouseFrame(document: Document, pageUrl: string): string | undefined {
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    const src = frame.getAttribute("src");
    if (!src) continue;
    try {
      const resolved = new URL(src, /^https?:/i.test(pageUrl) ? pageUrl : "https://boards.greenhouse.io/");
      if (/(^|\.)greenhouse\.io$/i.test(resolved.hostname)) return resolved.toString();
    } catch {
      // Not a URL: not the form's frame.
    }
  }
  return undefined;
}

function snapshot(html: string, url: string): FormSnapshot {
  const { document } = parseHTML(html);
  const base = { driverId: DRIVER_ID, url, questions: [] as FormQuestion[], errors: [] as string[] };

  // Anything that needs a person comes first: a page can show a thank-you heading and a challenge at once.
  if (visible(document, SECURITY_CODE_SELECTOR).length > 0) {
    // The prompt names the applicant's email address; it is not copied into the snapshot.
    return { ...base, state: "human-verification", humanVerification: { kind: "security-code", detail: "emailed verification code" } };
  }
  const challenge = detectChallenge(document);
  if (challenge) return { ...base, state: "human-verification", humanVerification: challenge };

  const form = visible(document, FORM_SELECTOR)[0];
  if (form) {
    let questions: FormQuestion[];
    try {
      questions = readQuestions(document, form);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("cannot address required control")) {
        throw new Error(`greenhouse: ${err.message}`, { cause: err });
      }
      throw err;
    }
    const submit = visible(form, SUBMIT_SELECTOR)[0];
    const submitId = submit?.getAttribute("id");
    const formId = form.getAttribute("id") ?? "";
    return {
      ...base,
      state: "form",
      questions,
      errors: readErrors(document, questions),
      ...(submit ? { submit: { selector: submitId ? byId(submitId) : `${byId(formId)} [type="submit"]` } } : {}),
    };
  }

  const confirmation = readConfirmation(document);
  if (confirmation !== undefined) return { ...base, state: "confirmation", confirmationText: confirmation };

  const frame = greenhouseFrame(document, url);
  // The embedded form lives in a cross-origin iframe this page's HTML does not contain.
  if (frame) throw new Error(`greenhouse: embedded Greenhouse form: open the iframe URL ${frame} directly`);

  let errorParam = false;
  try {
    errorParam = new URL(url).searchParams.get("error") === "true";
  } catch {
    // Not a parseable URL: the page text decides.
  }
  const bodyText = clean(document.body?.textContent ?? document.documentElement?.textContent);
  if (ALREADY_APPLIED_TEXT.test(bodyText)) return { ...base, state: "already-applied" };
  if (CLOSED_TEXT.test(bodyText) || errorParam) return { ...base, state: "closed" };
  if (RATE_LIMITED_TEXT.test(bodyText)) return { ...base, state: "rate-limited" };
  throw new Error("greenhouse: no application form, confirmation or known notice found on the page");
}

export function plan(snap: FormSnapshot, answers: ResolvedAnswer[]): FillAction[] {
  const actions: FillAction[] = [];
  for (const answer of answers) {
    const question = snap.questions.find((q) => q.id === answer.question.id);
    if (!question) throw new Error(`${snap.driverId}: answer for a question that is not on the form: "${answer.question.label}"`);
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
          if (wanted.length !== 1 || wanted[0] === undefined) throw new Error(`${snap.driverId}: cannot choose several options in the native list "${question.label}"`);
          actions.push({ type: "select-native", questionId, selector, optionText: wanted[0] });
        } else actions.push({ type: "type", questionId, selector, value: answer.value });
        break;
      default:
        throw new Error(`${snap.driverId}: unknown control "${question.control}" for "${question.label}"`);
    }
  }
  return actions;
}

export const greenhouseDriver: AtsDriver = {
  id: DRIVER_ID,
  label: "Greenhouse",
  /**
   * Greenhouse's own boards, and a careers page that carries `gh_jid` (unless
   * its host is another ATS). A `gh_jid` page usually embeds the form in a
   * cross-origin iframe; snapshot() then throws with the iframe URL to open.
   */
  matches(url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (HOSTS.test(parsed.hostname)) return true;
    return parsed.searchParams.has("gh_jid") && !OTHER_ATS_HOSTS.test(parsed.hostname);
  },
  snapshot,
  plan,
  submitAction(snap) {
    if (snap.state !== "form" || !snap.submit) return null;
    return { type: "click", questionId: "", selector: snap.submit.selector };
  },
};
