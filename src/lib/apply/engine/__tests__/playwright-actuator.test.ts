import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { createPlaywrightActuator, type LocatorLike, type PageLike } from "../playwright-actuator.js";

// Compile-time check only: a real Playwright Page is accepted as-is.
export const acceptsRealPage = (page: Page) => createPlaywrightActuator(page);

/** A hand-written fake Page that records every call. No browser is launched. */
function fakePage(waitForOption = async () => {}) {
  const calls: string[] = [];
  const locator = (path: string): LocatorLike => ({
    waitFor: waitForOption,
    click: async () => void calls.push(`${path}.click()`),
    fill: async (value) => void calls.push(`${path}.fill(${JSON.stringify(value)})`),
    pressSequentially: async (value) => void calls.push(`${path}.pressSequentially(${JSON.stringify(value)})`),
    selectOption: async (option) => void calls.push(`${path}.selectOption(${JSON.stringify(option)})`),
    setInputFiles: async (files) => void calls.push(`${path}.setInputFiles(${JSON.stringify(files)})`),
    setChecked: async (checked) => void calls.push(`${path}.setChecked(${checked})`),
    locator: (selector) => locator(`${path}.locator(${selector})`),
    filter: (options) => locator(`${path}.filter(${options.hasText})`),
    first: () => locator(`${path}.first()`),
  });
  const page: PageLike = {
    goto: async (url) => void calls.push(`goto(${url})`),
    url: () => "https://jobs.example.com/apply/1?step=2",
    evaluate: async <R>(_fn: () => R) => {
      calls.push("evaluate()");
      return "<!DOCTYPE html><html><body>live</body></html>" as R;
    },
    locator: (selector) => locator(`locator(${selector})`),
    close: async () => void calls.push("close()"),
  };
  return { page, calls };
}

describe("createPlaywrightActuator", () => {
  it("opens the url and reads the page's url and live html", async () => {
    const { page, calls } = fakePage();
    const actuator = createPlaywrightActuator(page);

    await actuator.open("https://jobs.example.com/apply/1");

    expect(await actuator.url()).toBe("https://jobs.example.com/apply/1?step=2");
    expect(await actuator.html()).toBe("<!DOCTYPE html><html><body>live</body></html>");
    expect(calls).toEqual(["goto(https://jobs.example.com/apply/1)", "evaluate()"]);
  });

  it("performs each action as the matching real gesture", async () => {
    const { page, calls } = fakePage();
    const actuator = createPlaywrightActuator(page);

    await actuator.perform({ type: "type", questionId: "a", selector: "#a", value: "Alex" });
    await actuator.perform({ type: "select-native", questionId: "b", selector: "#b", optionText: "Yes" });
    await actuator.perform({ type: "click", questionId: "c", selector: ".select__control" });
    await actuator.perform({ type: "click-option", questionId: "c", selector: "#listbox", optionText: "No" });
    await actuator.perform({ type: "upload", questionId: "d", selector: "#resume", fileRef: "/files/resume.pdf" });
    await actuator.perform({ type: "check", questionId: "e", selector: "#agree", checked: false });

    expect(calls).toEqual([
      'locator(#a).fill("Alex")',
      'locator(#b).selectOption({"label":"Yes"})',
      "locator(.select__control).click()",
      'locator(#listbox).locator([role="option"], option, label, li).filter(/^\\s*No\\s*$/).first().click()',
      'locator(#resume).setInputFiles("/files/resume.pdf")',
      "locator(#agree).setChecked(false)",
    ]);
  });

  it("clears a digits-only input and sends individual keystrokes", async () => {
    const { page, calls } = fakePage();
    await createPlaywrightActuator(page).perform({ type: "type-digits", questionId: "salary", selector: "#salary", value: "185000" });

    expect(calls).toEqual(['locator(#salary).fill("")', 'locator(#salary).pressSequentially("185000")']);
  });

  it("clicks an option by its whole text, among option elements only", async () => {
    const { page, calls } = fakePage();
    await createPlaywrightActuator(page).perform({ type: "click-option", questionId: "c", selector: "fieldset", optionText: "C++ (5+ years)" });

    const pattern = /filter\((\/.*\/)\)/.exec(calls[0] ?? "")?.[1] ?? "";
    const exact = new RegExp(pattern.slice(1, -1));
    expect(calls[0]).toContain('locator(fieldset).locator([role="option"], option, label, li)');
    expect(exact.test("  C++  (5+ years) ")).toBe(true);
    expect(exact.test("C++ (5+ years) or more")).toBe(false);
    expect(exact.test("C (5 years)")).toBe(false);
  });

  it("clears a typeahead query when no exact option becomes visible", async () => {
    const timeout = Object.assign(new Error("no exact option"), { name: "TimeoutError" });
    const { page, calls } = fakePage(async () => { throw timeout; });
    const result = await createPlaywrightActuator(page).perform({
      type: "click-option", questionId: "location", selector: '[role="listbox"]',
      optionSelector: '[role="option"]', optionText: "Canada", typeaheadInput: "#location",
    });
    expect(result).toBe(false);
    expect(calls).toEqual(['locator(#location).fill("")']);
  });

  it("resolves a fileRef through the caller's resolver", async () => {
    const { page, calls } = fakePage();
    const actuator = createPlaywrightActuator(page, { resolveFile: async (ref) => `/data/resumes/${ref}.pdf` });

    await actuator.perform({ type: "upload", questionId: "d", selector: "#resume", fileRef: "resume-eng" });

    expect(calls).toEqual(['locator(#resume).setInputFiles("/data/resumes/resume-eng.pdf")']);
  });

  it("closes the page, unless the caller keeps it", async () => {
    const closing = fakePage();
    await createPlaywrightActuator(closing.page).close();
    expect(closing.calls).toEqual(["close()"]);

    const kept = fakePage();
    await createPlaywrightActuator(kept.page, { keepOpen: true }).close();
    expect(kept.calls).toEqual([]);
  });

  it("says that a kept page stays open, and when it closes", () => {
    const { page } = fakePage();
    let closed = () => {};
    const kept = createPlaywrightActuator({ ...page, once: (_event, listener) => { closed = listener; } }, { keepOpen: true });
    const listener = vi.fn();
    if (kept.leavesOpen?.kind !== "page") throw new Error("expected a page");
    kept.leavesOpen.onClosed?.(listener);
    expect(listener).not.toHaveBeenCalled();
    closed();
    expect(listener).toHaveBeenCalledOnce();
    expect(createPlaywrightActuator(page).leavesOpen).toBeUndefined();
  });
});
