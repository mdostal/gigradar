import type { FormSnapshot } from "../types.js";

/** A required marker: an asterisk that ends a word or stands alone, not one inside a word. */
const REQUIRED_MARKER = /\*(?=\s|$)/;
const HELP_CLASS = /(help|hint|description|tooltip|sr-only|visually-hidden)/i;

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

export function clean(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

export function tagOf(el: Element): string {
  return el.tagName.toLowerCase();
}

export function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Attribute selectors, so ids and names with brackets ("question_7[]_1") need no CSS escaping. */
export function byId(id: string): string {
  return `[id=${quote(id)}]`;
}

/** Not shown: the element or an ancestor is `hidden`, `aria-hidden`, styled away, or inside a <template>. */
export function isHidden(el: Element): boolean {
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
export function readLabel(el: Element | null | undefined): { text: string; required: boolean } {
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
