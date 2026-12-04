// A scripted, in-memory FormActuator for tests: no browser, no network.
// The "page" is one of a set of named HTML states; performed actions are
// recorded and may move the page to another state through `transition`.
// Driver tests and runApplyItem() tests share it.
import { parseHTML } from "linkedom";
import type { FillAction, FormActuator } from "../types.js";

export interface FixtureActuatorOptions {
  /** Named page states: state name -> HTML. */
  states: Record<string, string>;
  /** The state the page is in once opened. */
  initial: string;
  /**
   * Called after each performed action with the current state name. Return
   * the next state name, or undefined to stay.
   */
  transition?(state: string, action: FillAction, performed: readonly FillAction[]): string | undefined;
  /** The page URL for a state. Defaults to the URL that was opened. */
  urlFor?(state: string, openedUrl: string): string;
  /** Return a message to make performing `action` throw (a selector that is not there, a browser crash). */
  failOn?(action: FillAction): string | undefined;
  /**
   * Treat the states as real HTML and refuse an action a browser could not
   * perform on the current state: its selector must match an element, and a
   * `click-option` text must be one of the options the container renders.
   * A driver test should set this, so a planned selector that resolves to
   * nothing fails the test instead of passing unnoticed.
   */
  checkSelectors?: boolean;
}

const OPTION_ELEMENTS = '[role="option"], option, label, li';

/**
 * Throws when `action` could not be performed on `html`. One allowance: a
 * `click-option` whose container is not in the HTML passes when the action
 * before it was a `click` for the same question, because a static fixture
 * cannot render the menu that click opens. Give the fixture an opened state
 * (and a transition to it) to have the option text checked too.
 */
export function assertActionResolves(html: string, action: FillAction, previous: FillAction | undefined, stateName = "fixture"): void | false {
  const { document } = parseHTML(html);
  let found: Element[];
  try {
    found = Array.from(document.querySelectorAll(action.selector));
  } catch (err) {
    throw new Error(`fixture actuator: invalid selector for ${action.type} in state "${stateName}": ${action.selector} (${err instanceof Error ? err.message : String(err)})`);
  }
  if (action.type === "click-option" && found.length === 0 && previous?.type === "click" && previous.questionId === action.questionId) return;
  if (found.length === 0 && action.type === "click-option" && action.typeaheadInput) return false;
  const container = found[0];
  if (!container) throw new Error(`fixture actuator: selector for ${action.type} matches nothing in state "${stateName}": ${action.selector}`);
  if (action.type !== "click-option") return;
  const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const options = Array.from(container.querySelectorAll(action.optionSelector ?? OPTION_ELEMENTS)).map(text);
  if (!options.includes(action.optionText.replace(/\s+/g, " ").trim())) {
    if (action.typeaheadInput) return false;
    throw new Error(`fixture actuator: no option "${action.optionText}" in ${action.selector} in state "${stateName}" (rendered: ${options.join(" | ") || "none"})`);
  }
}

export interface FixtureActuator extends FormActuator {
  /** Every action performed, in order. */
  readonly performed: FillAction[];
  /** Every URL opened, in order. */
  readonly opened: string[];
  /** Every state the page has been in, in order, starting with the initial one once opened. */
  readonly visited: string[];
  /** How many times close() was called. */
  readonly closed: number;
  /** The current state name. */
  readonly state: string;
}

export function createFixtureActuator(options: FixtureActuatorOptions): FixtureActuator {
  const performed: FillAction[] = [];
  const opened: string[] = [];
  const visited: string[] = [];
  let state = options.initial;
  let closed = 0;

  function htmlOf(name: string): string {
    const html = options.states[name];
    if (html === undefined) throw new Error(`fixture actuator: unknown state "${name}"`);
    return html;
  }

  function requireOpen(): string {
    const url = opened[opened.length - 1];
    if (url === undefined) throw new Error("fixture actuator: nothing is open");
    return url;
  }

  return {
    performed,
    opened,
    visited,
    get closed() {
      return closed;
    },
    get state() {
      return state;
    },
    async open(url) {
      htmlOf(options.initial);
      opened.push(url);
      state = options.initial;
      visited.push(state);
    },
    async html() {
      requireOpen();
      return htmlOf(state);
    },
    async url() {
      const openedUrl = requireOpen();
      return options.urlFor ? options.urlFor(state, openedUrl) : openedUrl;
    },
    async perform(action) {
      requireOpen();
      const failure = options.failOn?.(action);
      if (failure !== undefined) throw new Error(failure);
      const outcome = options.checkSelectors ? assertActionResolves(htmlOf(state), action, performed[performed.length - 1], state) : undefined;
      performed.push(action);
      const next = options.transition?.(state, action, performed);
      if (next !== undefined && next !== state) {
        htmlOf(next);
        state = next;
        visited.push(state);
      }
      return outcome;
    },
    async close() {
      closed += 1;
    },
  };
}
