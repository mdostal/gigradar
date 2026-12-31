import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { wakeAfterActions, wakeRouter } from "../navigation-wake";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("wakes the page for a while after a click or submit, and is idle otherwise", () => {
  const page = new EventTarget();
  const wake = vi.fn();
  const remove = wakeAfterActions(page, wake);
  vi.advanceTimersByTime(60_000);
  expect(wake).not.toHaveBeenCalled();

  page.dispatchEvent(new Event("click"));
  page.dispatchEvent(new Event("submit"));
  vi.advanceTimersByTime(1_000);
  expect(wake).toHaveBeenCalledTimes(4);
  vi.advanceTimersByTime(60_000);
  expect(wake).toHaveBeenCalledTimes(40);
  expect(vi.getTimerCount()).toBe(0);

  page.dispatchEvent(new Event("click"));
  remove();
  page.dispatchEvent(new Event("click"));
  expect(vi.getTimerCount()).toBe(0);
});

it("wakes the page when code asks for it, long after the last click", () => {
  const page = new EventTarget();
  vi.stubGlobal("document", page);
  const wake = vi.fn();
  const remove = wakeAfterActions(page, wake);
  vi.advanceTimersByTime(60_000);
  wakeRouter();
  vi.advanceTimersByTime(1_000);
  expect(wake).toHaveBeenCalledTimes(4);
  remove();
  vi.unstubAllGlobals();
});
