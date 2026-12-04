// A scripted, in-memory FormActuator for tests: no browser, no network.
// The "page" is one of a set of named HTML states; performed actions are
// recorded and may move the page to another state through `transition`.
// Driver tests and runApplyItem() tests share it.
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
      performed.push(action);
      const next = options.transition?.(state, action, performed);
      if (next !== undefined && next !== state) {
        htmlOf(next);
        state = next;
        visited.push(state);
      }
    },
    async close() {
      closed += 1;
    },
  };
}
