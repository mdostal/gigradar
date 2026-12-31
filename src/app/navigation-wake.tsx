"use client";

import { useEffect, useReducer } from "react";

const EVERY_MS = 250;
const FOR_MS = 10_000;
const WAKE_EVENT = "gigradar:wake";

/** For an update no click started, such as an answer that was polled for: call it next to `router.refresh()`. */
export function wakeRouter(): void {
  document.dispatchEvent(new Event(WAKE_EVENT));
}

/** Calls `wake` every quarter second for ten seconds after each click, submit or `wakeRouter()` on `target`. Returns the clean-up. */
export function wakeAfterActions(target: EventTarget, wake: () => void): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let until = 0;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };
  const start = () => {
    until = Date.now() + FOR_MS;
    timer ??= setInterval(() => {
      wake();
      if (Date.now() >= until) stop();
    }, EVERY_MS);
  };
  for (const type of ["click", "submit", WAKE_EVENT]) target.addEventListener(type, start, { capture: true });
  return () => {
    stop();
    for (const type of ["click", "submit", WAKE_EVENT]) target.removeEventListener(type, start, { capture: true });
  };
}

/**
 * Keeps a click from looking dead. The router shows a new page (or a server
 * action's result) in a React transition that waits for the server's answer.
 * Now and then React misses the wake-up when that answer arrives, and the old
 * page stays until something else renders: with the strip's clock, up to 30 s.
 * Any state change makes React try the waiting transition again, so this
 * makes a few empty ones after each click or submit. It draws nothing.
 */
export function NavigationWake() {
  const [, wake] = useReducer((n: number) => n + 1, 0);
  useEffect(() => wakeAfterActions(document, wake), []);
  return null;
}
