import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";
import { leverDriver } from "../lever.js";

const POSTING = "https://jobs.lever.co/example-robotics/example-posting";
const APPLY = `${POSTING}/apply`;
const fixture = (name: string) => readFileSync(new URL(`../__fixtures__/lever/${name}.html`, import.meta.url), "utf8");
const APPLICATION = fixture("application");
const OFFICE = "Can you work from our Denver office?";
const SAVED = [
  { topic: "office", question: OFFICE, answer: "Yes" },
  { topic: "tools", question: "Which tools have you used?", answer: "Rust; Go" },
  { topic: "project", question: "What would you build first?", answer: "A test harness." },
  { topic: "survey-location", question: "What is your location?", answer: "Canada" },
];

function apply(outcome: "confirmation" | "challenge", saved = SAVED) {
  registerBuiltinAtsDrivers();
  const states = { application: APPLICATION, confirmation: fixture("confirmation"), challenge: "" };
  const actuator = createFixtureActuator({
    states,
    initial: "application",
    checkSelectors: true,
    urlFor: (state) => state === "confirmation" ? `${POSTING}/thanks` : APPLY,
    transition(state, action) {
      if (state !== "application") throw new Error("the attempt continued after submit");
      const { document } = parseHTML(states.application);
      const target = document.querySelector(action.selector);
      if (action.type === "click" && action.selector.endsWith("#btn-submit")) {
        states.challenge = states.application.replace("</body>", `${fixture("challenge")}</body>`);
        return outcome;
      }
      if (action.type === "type" && target?.localName === "textarea") target.textContent = action.value;
      else if (action.type === "type") target?.setAttribute("value", action.value);
      else if (action.type === "select-native") {
        for (const option of target?.querySelectorAll("option") ?? []) {
          option.toggleAttribute("selected", option.textContent === action.optionText);
        }
      } else if (action.type === "click-option") {
        const option = Array.from(target?.querySelectorAll("label") ?? []).find((label) => label.textContent?.trim() === action.optionText);
        const input = option?.querySelector("input");
        if (input?.matches('[type="radio"]')) {
          for (const radio of target?.querySelectorAll('[type="radio"]') ?? []) radio.removeAttribute("checked");
          input.setAttribute("checked", "");
        } else {
          input?.toggleAttribute("checked");
        }
      }
      states.application = document.toString();
      return undefined;
    },
  });
  const onNeedsAnswer = vi.fn();
  const decideSubmit = vi.fn(() => ({ allowed: true, reasons: [] }));
  const result = runApplyItem({
    gigKey: "lever:example-posting", url: APPLY, role: "Example engineer",
    resume: { id: "fixture-resume", fileRef: "/fixture/morgan-test.pdf" },
  }, {
    actuator, resolveDriver: resolveAtsDriver, onNeedsAnswer, decideSubmit, settle: { sleep: async () => {} },
    knowledge: { profile: { fullName: "Morgan Test" }, recall: () => saved },
  });
  return { actuator, result, onNeedsAnswer, decideSubmit };
}

describe("Lever driver", () => {
  it("registers only for Lever application URLs", () => {
    registerBuiltinAtsDrivers();
    expect(resolveAtsDriver(`${APPLY}/?source=example`)).toBe(leverDriver);
    for (const url of [POSTING, `${APPLY}/other`, "https://jobs.lever.co.example.com/example/job/apply", "not a URL"]) {
      expect(leverDriver.matches(url)).toBe(false);
    }
  });

  it("reads the resume, custom questions and the EEO select", () => {
    const snapshot = leverDriver.snapshot(APPLICATION, APPLY);
    expect(snapshot.state).toBe("form");
    expect(snapshot.questions).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Resume/CV", kind: "file", required: true }),
      expect.objectContaining({ label: OFFICE, kind: "radio", required: true, options: ["No", "Yes"] }),
      expect.objectContaining({ label: "Which tools have you used?", kind: "multiselect", currentValue: "Ruby" }),
      expect.objectContaining({ label: "What would you build first?", kind: "textarea", format: { maxLength: 250 } }),
      expect.objectContaining({ label: "What is your location?", kind: "select", options: ["Canada", "United States"] }),
    ]));
  });

  it("fills by visible option text and records the observed confirmation", async () => {
    const { result, actuator, decideSubmit } = apply("confirmation");
    expect(await result).toMatchObject({ status: "submitted", confirmation: "Application submitted!", submitAttempted: true });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(actuator.performed.flatMap((action) => action.type === "click-option" ? [action.optionText] : [])).toEqual(["Yes", "Rust", "Go", "Ruby"]);
    expect(actuator.performed).toContainEqual(expect.objectContaining({ type: "upload", fileRef: "/fixture/morgan-test.pdf" }));
    expect(actuator.performed).toContainEqual(expect.objectContaining({ type: "select-native", optionText: "Canada" }));
  });

  it("stops before filling or submitting when a required answer matches no option", async () => {
    const { result, actuator, onNeedsAnswer, decideSubmit } = apply("confirmation", [
      ...SAVED.slice(1), { topic: "office", question: OFFICE, answer: "Sometimes" },
    ]);
    expect(await result).toMatchObject({ status: "needs-answer", submitAttempted: false });
    expect(onNeedsAnswer).toHaveBeenCalledWith(expect.objectContaining({ label: OFFICE, options: ["No", "Yes"] }), expect.anything());
    expect(actuator.performed).toEqual([]);
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("reports hCaptcha after one submit and leaves the entered answers in place", async () => {
    const { result, actuator } = apply("challenge");
    expect(await result).toMatchObject({ status: "needs-human", reasons: ["human verification required: hcaptcha"], submitAttempted: true });
    expect(actuator.state).toBe("challenge");
    expect(actuator.performed.filter((action) => action.type === "click")).toHaveLength(1);
    expect(actuator.performed.at(-1)).toMatchObject({ type: "click", selector: "form#application-form #btn-submit" });
    const { document } = parseHTML(await actuator.html());
    expect(document.querySelector('input[name="name"]')?.getAttribute("value")).toBe("Morgan Test");
    expect(document.querySelector('input[type="radio"][checked]')?.getAttribute("value")).toBe("option-2");
  });

  it("requires the visible confirmation for the same posting", () => {
    const thanks = fixture("confirmation");
    expect(leverDriver.snapshot(thanks, `${POSTING}/thanks`, APPLY).state).toBe("confirmation");
    expect(() => leverDriver.snapshot(thanks.replace("<h3 ", "<h3 hidden "), `${POSTING}/thanks`, APPLY)).toThrow();
    expect(() => leverDriver.snapshot(thanks, "https://jobs.lever.co/example-robotics/another-posting/thanks", APPLY)).toThrow();
  });
});
