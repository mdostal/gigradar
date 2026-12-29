// @vitest-environment happy-dom
// PANT-3920 (#722): the panel comes back after a reload, shows the open
// application's facts and steps, highlights the current control, and keeps
// third-party text as text.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GUIDED_HIGHLIGHT_ID, GUIDED_PANEL_HOST_ID, attachGuidedOverlay, type GuidedPagePort } from "../overlay.js";
import { guidedView, markStep, setTarget, startGuided, type GuidedState } from "../session.js";

const now = "2026-03-01T10:00:00.000Z";
let state: GuidedState;

beforeEach(() => {
  // The panel uses a closed shadow root; open it here so the test can read it.
  const original = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, "attachShadow").mockImplementation(function (this: Element) {
    return original.call(this, { mode: "open" });
  });
  document.body.innerHTML = `<form><input id="email"><button id="submit">Submit</button></form>`;
  state = startGuided([
    {
      gigKey: "board:1", episodeId: "e1", company: "Acme <img src=x onerror=alert(1)>", role: "Engineer",
      about: "Acme builds invoicing software.", payAsked: "USD 120/hour", reason: "captcha",
      resume: { id: "r1", label: "Invented CV", link: "http://localhost:3000/config" },
    },
    { gigKey: "board:2", episodeId: "e2", company: "Beta", role: "Designer", reason: "other" },
  ], now);
});
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ""; });

function fakePage(): GuidedPagePort & { reload(): Promise<void> } {
  const listeners: (() => void)[] = [];
  return {
    evaluate: async script => (0, eval)(script),
    onLoad: listener => { listeners.push(listener); },
    async reload() {
      document.body.innerHTML = `<form><input id="email"><button id="submit">Submit</button></form>`;
      for (const l of listeners) l();
      await new Promise(r => setTimeout(r, 0));
    },
  };
}

const panel = () => document.getElementById(GUIDED_PANEL_HOST_ID)?.shadowRoot ?? null;

it("draws the panel with company, role, about, pay, resume link and numbered steps", async () => {
  const page = fakePage();
  const overlay = attachGuidedOverlay(page, () => guidedView(state));
  await overlay.refresh();
  const root = panel()!;
  expect(root.querySelector("h2")!.textContent).toBe("Acme <img src=x onerror=alert(1)>");
  expect(root.querySelector("img")).toBeNull();
  const text = root.textContent!;
  expect(text).toContain("Engineer");
  expect(text).toContain("Acme builds invoicing software.");
  expect(text).toContain("USD 120/hour");
  expect(text).toContain("0 of 2 done");
  expect(root.querySelector("a")!.getAttribute("href")).toBe("http://localhost:3000/config");
  expect([...root.querySelectorAll("li")].map(li => li.getAttribute("data-step"))).toEqual(["fill", "human-check", "review", "submit"]);
  expect(root.querySelector("[aria-current=step]")!.getAttribute("data-step")).toBe("fill");
});

it("comes back after a reload with the same view, and follows the session", async () => {
  const page = fakePage();
  const overlay = attachGuidedOverlay(page, () => guidedView(state));
  await overlay.refresh();
  const before = panel()!.textContent;
  await page.reload();
  expect(document.querySelectorAll(`#${GUIDED_PANEL_HOST_ID}`)).toHaveLength(1);
  expect(panel()!.textContent).toBe(before);

  state = markStep(state, "board:1", "fill", "agent");
  await page.reload();
  expect(panel()!.querySelector("[aria-current=step]")!.getAttribute("data-step")).toBe("human-check");
});

it("highlights the current step's control and replaces, not stacks, the panel", async () => {
  const page = fakePage();
  const overlay = attachGuidedOverlay(page, () => guidedView(state));
  state = setTarget(state, "board:1", "fill", "#email");
  await overlay.refresh();
  await overlay.refresh();
  expect(document.querySelectorAll(`#${GUIDED_PANEL_HOST_ID}`)).toHaveLength(1);
  expect(document.getElementById(GUIDED_HIGHLIGHT_ID)).not.toBeNull();
  state = setTarget(state, "board:1", "fill", null);
  await overlay.refresh();
  expect(document.getElementById(GUIDED_HIGHLIGHT_ID)).toBeNull();
});
