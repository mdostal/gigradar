// A thin FormActuator over a Playwright Page: the only apply-engine file
// that drives a browser. It performs each FillAction with a real user
// gesture (a real click, real typing, a real file chooser input) and reads
// the page back as HTML for the pure drivers.
//
// It owns no browser lifecycle and no session: the caller creates the Page
// (with whatever logged-in context it needs) and decides what close() does.
import type { FillAction, FormActuator } from "./types.js";

/** The slice of Playwright's Locator this file uses. A real Locator satisfies it. */
export interface LocatorLike {
  click(): Promise<void>;
  waitFor(options: { state: "visible"; timeout: number }): Promise<void>;
  fill(value: string): Promise<void>;
  pressSequentially(value: string): Promise<void>;
  selectOption(option: { label: string }): Promise<unknown>;
  setInputFiles(files: string): Promise<void>;
  setChecked(checked: boolean): Promise<void>;
  locator(selector: string): LocatorLike;
  filter(options: { hasText: RegExp }): LocatorLike;
  first(): LocatorLike;
}

/** The slice of Playwright's Page this file uses. A real Page satisfies it. */
export interface PageLike {
  goto(url: string): Promise<unknown>;
  url(): string;
  evaluate<R>(pageFunction: () => R): Promise<R>;
  locator(selector: string): LocatorLike;
  close(): Promise<void>;
  once?(event: "close", listener: () => void): unknown;
}

export interface PlaywrightActuatorOptions {
  /** Resolves an action's `fileRef` to a local path. Default: the fileRef is the path. */
  resolveFile?(fileRef: string): string | Promise<string>;
  /** Leave the page open on close() (the caller owns it). Default: close the page. */
  keepOpen?: boolean;
}

/**
 * Runs IN THE PAGE. Serialises the document with the live form state
 * written into attributes: `page.content()` alone shows the HTML as loaded,
 * not what was typed, ticked or selected since. The page itself is not
 * modified; the state is copied onto a clone.
 */
function serializeLiveDom(): string {
  const root = document.documentElement;
  const copy = root.cloneNode(true) as HTMLElement;
  const live = root.querySelectorAll("input, textarea, select");
  const cloned = copy.querySelectorAll("input, textarea, select");
  live.forEach((el, i) => {
    const twin = cloned[i];
    if (!twin) return;
    if (el instanceof HTMLTextAreaElement) {
      twin.textContent = el.value;
    } else if (el instanceof HTMLSelectElement) {
      Array.from(el.options).forEach((option, n) => {
        const twinOption = (twin as HTMLSelectElement).options[n];
        if (!twinOption) return;
        if (option.selected) twinOption.setAttribute("selected", "");
        else twinOption.removeAttribute("selected");
      });
    } else if (el instanceof HTMLInputElement) {
      if (el.type === "checkbox" || el.type === "radio") {
        if (el.checked) twin.setAttribute("checked", "");
        else twin.removeAttribute("checked");
      } else if (el.type !== "file" && el.type !== "password") {
        twin.setAttribute("value", el.value);
      }
    }
  });
  return `<!DOCTYPE html>${copy.outerHTML}`;
}

const OPTION_ELEMENTS = '[role="option"], option, label, li';

/** Matches an element whose whole text is `text`, give or take surrounding and repeated whitespace. */
function exactText(text: string): RegExp {
  const escaped = text
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return new RegExp(`^\\s*${escaped}\\s*$`);
}

export function createPlaywrightActuator(page: PageLike, options: PlaywrightActuatorOptions = {}): FormActuator {
  return {
    async open(url) {
      await page.goto(url);
    },
    async html() {
      return page.evaluate(serializeLiveDom);
    },
    async url() {
      return page.url();
    },
    async perform(action: FillAction) {
      const target = page.locator(action.selector);
      switch (action.type) {
        case "type":
          await target.fill(action.value);
          return;
        case "type-digits":
          await target.fill("");
          await target.pressSequentially(action.value);
          return;
        case "select-native":
          await target.selectOption({ label: action.optionText });
          return;
        case "click":
          await target.click();
          return;
        case "click-option": {
          // By the option's exact visible text, never by position. Only option elements are
          // candidates: a legend or heading that happens to read the same is not an option.
          const optionSelector = action.optionSelector ?? OPTION_ELEMENTS;
          const option = target.locator(action.typeaheadInput ? `:is(${optionSelector}):visible` : optionSelector)
            .filter({ hasText: exactText(action.optionText) });
          if (action.typeaheadInput) {
            try {
              await option.waitFor({ state: "visible", timeout: 5000 });
            } catch (error) {
              if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
              await page.locator(action.typeaheadInput).fill("");
              return false;
            }
            await option.click();
            return;
          }
          await option.first().click();
          return;
        }
        case "upload":
          await target.setInputFiles(options.resolveFile ? await options.resolveFile(action.fileRef) : action.fileRef);
          return;
        case "check":
          await target.setChecked(action.checked);
          return;
      }
    },
    async close() {
      if (!options.keepOpen) await page.close();
    },
    ...(options.keepOpen && { leavesOpen: { kind: "page" as const, onClosed: (listener: () => void) => void page.once?.("close", listener) } }),
  };
}
