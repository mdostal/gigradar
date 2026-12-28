// A FormActuator over T3 Code's shared preview browser (PANT-2014): the
// apply engine fills a form in the same browser the user sees in their T3
// thread, instead of a Playwright browser of its own.
//
// T3's `preview_*` tools exist only for an agent running inside a T3
// thread (T3 docs, outside-agents.md), so this file never calls T3 itself.
// It speaks to an injected PreviewToolCaller: one call per `preview_*`
// tool invocation, with the tool's own argument names. The MCP relay
// (src/lib/apply/t3-relay.ts) is the caller in production: the agent makes
// each call and hands the result back.
//
// Shadow focus: the tab opens in the background (`preview_open` with
// `open: false`), so filling never takes the user's screen. `reveal()`
// shows it (`open: true`) and is only called when a person is needed: a
// CAPTCHA or sign-in on handoff, or the final review.
//
// Every gesture is a real one through `preview_act` (click, type, select,
// upload). `preview_evaluate` only reads the page, and marks the option a
// click-option action will then click for real.
import path from "node:path";

import type { FillAction, FormActuator } from "./types.js";

export type PreviewToolName =
  | "preview_open"
  | "preview_navigate"
  | "preview_status"
  | "preview_act"
  | "preview_evaluate";

/** Performs one T3 `preview_*` tool call and returns its structured result. Throws when the tool failed. */
export interface PreviewToolCaller {
  call(tool: PreviewToolName, args: Record<string, unknown>): Promise<unknown>;
}

export interface T3PreviewActuatorOptions {
  /** Drive this existing tab instead of opening a new one. */
  tabId?: string;
  /** T3 browser profile id or name for the new tab (its cookies are the logins used). Default: the user's default profile. */
  profileId?: string;
  /** Show the tab from the start. Default false: shadow focus until reveal(). */
  reveal?: boolean;
  /** Resolves an action's `fileRef` to a local path. Default: the fileRef is the path. T3 needs an absolute path. */
  resolveFile?(fileRef: string): string | Promise<string>;
  /** Per-action timeout passed to T3 (it defaults to 15000 ms, max 60000). */
  timeoutMs?: number;
  /** Relay the whole page, scripts and styles included. Default false: they are trimmed in the page (see TRIM). */
  untrimmed?: boolean;
}

export interface T3PreviewActuator extends FormActuator {
  /** The T3 tab being driven, once open() has run (or the tab passed in). */
  readonly tabId: string | undefined;
  /** Show the tab to the user. For a handoff (CAPTCHA, sign-in) or the final review only. */
  reveal(): Promise<void>;
}

/** `preview_evaluate` returns at most 64 KB; a chunk this long stays under that even when every character needs escaping. */
const HTML_CHUNK = 16_000;
/** A page larger than this is not an application form. */
const HTML_MAX = 8_000_000;
const TYPEAHEAD_WAIT_MS = 5_000;
const DOM_KEY = "__gigradarDom";

/**
 * FNV-1a over UTF-16 code units. The page computes it over what it hands
 * out and this process over what the agent handed back, so a chunk the
 * agent truncated or altered on the way is caught instead of read as the
 * page. PAGE_HASH is the same function as source text for the page; a test
 * checks the two agree.
 */
export function pageHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}
export const PAGE_HASH = `((s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
})`;

/**
 * Removed from the copy before it is read, because no driver reads them
 * and every character is relayed through the agent: scripts, styles,
 * stylesheet links and the drawing inside inline SVG icons (the svg
 * element itself and its attributes stay). Iframes, hidden fields, style
 * attributes and templates stay: drivers read those.
 */
const TRIM = 'script, style, link, svg *';

/**
 * Runs IN THE PAGE (as a string, so no bundler helper leaks into it). The
 * same live-state serialisation as the Playwright actuator: typed, ticked
 * and selected values are copied onto a clone as attributes, the page is
 * not modified. The result is parked on `window` and read back in chunks.
 */
const serializeLiveDom = (trim: string) => `(() => {
  const hash = ${PAGE_HASH};
  const root = document.documentElement;
  const copy = root.cloneNode(true);
  const live = root.querySelectorAll("input, textarea, select");
  const cloned = copy.querySelectorAll("input, textarea, select");
  live.forEach((el, i) => {
    const twin = cloned[i];
    if (!twin) return;
    if (el instanceof HTMLTextAreaElement) {
      twin.textContent = el.value;
    } else if (el instanceof HTMLSelectElement) {
      Array.from(el.options).forEach((option, n) => {
        const twinOption = twin.options[n];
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
  if (${JSON.stringify(trim)}) copy.querySelectorAll(${JSON.stringify(trim)}).forEach((el) => el.remove());
  const html = "<!DOCTYPE html>" + copy.outerHTML;
  window.${DOM_KEY} = html;
  return { length: html.length, hash: hash(html) };
})()`;

function readChunkScript(at: number): string {
  return `(() => {
  const page = window.${DOM_KEY};
  if (typeof page !== "string") return null;
  const chunk = page.slice(${at}, ${at + HTML_CHUNK});
  return { chunk, hash: ${PAGE_HASH}(chunk) };
})()`;
}

const OPTION_ELEMENTS = '[role="option"], option, label, li';

/**
 * Runs IN THE PAGE. Finds the option whose whole text is `text` (give or
 * take whitespace) among option elements inside every `container` match,
 * waiting up to `waitMs` for a typeahead to render it, and marks it with
 * `data-gigradar-pick` so a real click can target it. Resolves true when
 * one was marked.
 */
function markOptionScript(container: string, optionSelector: string, text: string, token: string, waitMs: number, visibleOnly: boolean): string {
  const args = JSON.stringify({ container, optionSelector, text, token, waitMs, visibleOnly });
  return `(async (a) => {
  const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const want = norm(a.text);
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const find = () => {
    for (const box of document.querySelectorAll(a.container)) {
      for (const el of box.querySelectorAll(a.optionSelector)) {
        if (norm(el.textContent) === want && (!a.visibleOnly || visible(el))) return el;
      }
    }
    return null;
  };
  const deadline = Date.now() + a.waitMs;
  let el = find();
  while (!el && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    el = find();
  }
  if (!el) return false;
  el.setAttribute("data-gigradar-pick", a.token);
  return true;
})(${args})`;
}

function checkedStateScript(selector: string): string {
  return `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? Boolean(el.checked) : null; })()`;
}

function valueOf(result: unknown): unknown {
  return result && typeof result === "object" && "value" in result ? (result as { value: unknown }).value : undefined;
}

function field(result: unknown, key: string): unknown {
  return result && typeof result === "object" ? (result as Record<string, unknown>)[key] : undefined;
}

export function createT3PreviewActuator(tools: PreviewToolCaller, options: T3PreviewActuatorOptions = {}): T3PreviewActuator {
  let tabId = options.tabId;
  let picks = 0;
  const timing = options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs };

  const tab = (): { tabId: string } => {
    if (!tabId) throw new Error("T3 preview actuator: no tab is open (call open() first)");
    return { tabId };
  };
  const act = (args: Record<string, unknown>) => tools.call("preview_act", { ...tab(), ...timing, ...args });
  const evaluate = async (expression: string): Promise<unknown> => valueOf(await tools.call("preview_evaluate", { ...tab(), expression }));

  return {
    get tabId() {
      return tabId;
    },

    get leavesOpen() {
      return { kind: "tab" as const, tabId };
    },

    async open(url) {
      if (!tabId) {
        // A blank background tab first, then a navigation that waits for the
        // page to load: preview_open itself does not promise a loaded page.
        const opened = await tools.call("preview_open", {
          open: options.reveal === true,
          reuseExistingTab: false,
          ...(options.profileId ? { profileId: options.profileId } : {}),
        });
        const id = field(opened, "tabId");
        if (typeof id !== "string" || id === "") throw new Error("T3 preview actuator: preview_open returned no tabId");
        tabId = id;
      }
      await tools.call("preview_navigate", { ...tab(), url, readiness: "load", ...timing });
    },

    async html() {
      const page = await evaluate(serializeLiveDom(options.untrimmed ? "" : TRIM));
      const length = field(page, "length");
      const hash = field(page, "hash");
      if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || typeof hash !== "number") {
        throw new Error("T3 preview actuator: could not read the page");
      }
      if (length > HTML_MAX) throw new Error(`T3 preview actuator: page is too large to read (${length} characters)`);
      let html = "";
      for (let at = 0; at < length; at += HTML_CHUNK) {
        const read = await evaluate(readChunkScript(at));
        const chunk = field(read, "chunk");
        if (typeof chunk !== "string") throw new Error("T3 preview actuator: the page changed while it was read");
        // The page's own hash of the chunk against the chunk as handed back.
        if (chunk.length !== Math.min(HTML_CHUNK, length - at) || field(read, "hash") !== pageHash(chunk)) {
          throw new Error(`T3 preview actuator: part of the page came back altered (characters ${at} to ${at + chunk.length}); not read`);
        }
        html += chunk;
      }
      if (html.length !== length || pageHash(html) !== hash) throw new Error("T3 preview actuator: the page came back altered; not read");
      await evaluate(`(() => { delete window.${DOM_KEY}; return true; })()`);
      return html;
    },

    async url() {
      const url = field(await tools.call("preview_status", tab()), "url");
      if (typeof url !== "string") throw new Error("T3 preview actuator: the tab has no URL");
      return url;
    },

    async perform(action: FillAction) {
      switch (action.type) {
        case "type":
        case "type-digits":
          // T3 types the literal text as keystrokes; clear=true replaces what is there.
          await act({ action: "type", selector: action.selector, text: action.value, clear: true });
          return;
        case "select-native":
          await act({ action: "select", selector: action.selector, values: [action.optionText] });
          return;
        case "click":
          await act({ action: "click", selector: action.selector });
          return;
        case "click-option": {
          const token = `p${++picks}`;
          const marked = await evaluate(markOptionScript(
            action.selector,
            action.optionSelector ?? OPTION_ELEMENTS,
            action.optionText,
            token,
            action.typeaheadInput ? TYPEAHEAD_WAIT_MS : 0,
            Boolean(action.typeaheadInput),
          ));
          if (marked !== true) {
            if (action.typeaheadInput) {
              await act({ action: "type", selector: action.typeaheadInput, text: "", clear: true });
              return false;
            }
            throw new Error(`no option "${action.optionText}" in ${action.selector}`);
          }
          await act({ action: "click", selector: `[data-gigradar-pick="${token}"]` });
          return;
        }
        case "upload": {
          const file = options.resolveFile ? await options.resolveFile(action.fileRef) : action.fileRef;
          if (!path.isAbsolute(file)) throw new Error("T3 preview actuator: an upload needs an absolute file path");
          await act({ action: "upload", selector: action.selector, paths: [file] });
          return;
        }
        case "check": {
          const checked = await evaluate(checkedStateScript(action.selector));
          if (checked === null || checked === undefined) throw new Error(`nothing to check at ${action.selector}`);
          if (checked !== action.checked) await act({ action: "click", selector: action.selector });
          return;
        }
      }
    },

    async reveal() {
      await tools.call("preview_open", { ...tab(), open: true });
    },

    async close() {
      // T3 gives agents no tool to close a tab. The tab stays in the
      // thread's browser, in the background, for the user to close.
    },
  };
}

/**
 * A handOff for runNextApplication()/runApplyItem(): shows the tab to the
 * user and keeps it open for them. This is the only point the engine itself
 * takes the user's screen.
 */
export function revealOnHandOff(actuator: T3PreviewActuator): () => Promise<boolean> {
  return async () => {
    await actuator.reveal();
    return true;
  };
}
