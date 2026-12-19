import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";
import { workableDriver } from "../workable.js";

const URL_FORM = "https://apply.workable.com/example-observatory/j/A1B2C3D4E5/apply/";
const fixture = (name: string) => readFileSync(new URL(`../__fixtures__/workable/${name}.html`, import.meta.url), "utf8");
const form = fixture("application-form");
const listbox = `<ul role="listbox" id="input_language_listbox">
  <li role="option">Professional working proficiency</li>
  <li role="option">Native or bilingual</li>
</ul>`;
const filled = form
  .replace('id="firstname"', 'id="firstname" value="Avery"')
  .replace('value="" selected', 'value=""')
  .replace('value="east"', 'value="east" selected')
  .replace('id="input_language_input"', 'id="input_language_input" value="Native or bilingual"')
  .replace('id="sponsorship-yes"', 'id="sponsorship-yes" checked')
  .replace('id="relocation"', 'id="relocation" checked')
  .replace('id="start"', 'id="start" value="2028-02-29"');

function replay({ date = "2028-02-29", outcome = "confirmation" } = {}) {
  const states = {
    form,
    options: form.replace("</form>", `${listbox}</form>`),
    filled,
    confirmation: fixture("confirmation"),
    verification: fixture("verification"),
  };
  const actuator = createFixtureActuator({
    states,
    initial: "form",
    checkSelectors: true,
    transition(_state, action) {
      if (action.type === "click") return action.questionId ? "options" : outcome;
      if (action.type === "upload") return "filled";
      return undefined;
    },
  });
  const saved = [
    { topic: "office", question: "Preferred office", answer: "East Campus" },
    { topic: "english", question: "What is your proficiency level in English?", answer: "Native or bilingual" },
    { topic: "sponsorship", question: "Will you require sponsorship?", answer: "Yes" },
    { topic: "relocation", question: "Open to relocation", answer: "Yes" },
    { topic: "start", question: "Earliest start date", answer: date },
  ];
  const decideSubmit = vi.fn(() => ({ allowed: true, reasons: [] }));
  const onNeedsAnswer = vi.fn();
  const result = runApplyItem({
    gigKey: "workable:A1B2C3D4E5",
    url: URL_FORM,
    resume: { id: "example-cv", fileRef: "/fixtures/avery-example.pdf" },
  }, {
    resolveDriver: resolveAtsDriver,
    actuator,
    knowledge: { profile: { firstName: "Avery" }, recall: () => saved },
    decideSubmit,
    onNeedsAnswer,
    settle: { attempts: 1 },
  });
  return { result, actuator, decideSubmit, onNeedsAnswer };
}

describe("Workable application driver", () => {
  registerBuiltinAtsDrivers();

  it("routes only Workable application URLs to the built-in driver", () => {
    expect(resolveAtsDriver(URL_FORM)?.id).toBe("workable");
    expect(resolveAtsDriver("https://apply.workable.com/j/A1B2C3D4E5/apply?source=example")?.id).toBe("workable");
    expect(resolveAtsDriver("https://apply.workable.com.example.org/j/A1B2C3D4E5/apply")).toBeUndefined();
    expect(resolveAtsDriver("https://apply.workable.com/example-observatory/")).toBeUndefined();
  });

  it("reads verbatim question labels, kinds, required flags and choice text", () => {
    const snapshot = workableDriver.snapshot(form, URL_FORM);
    expect(snapshot.state).toBe("form");
    expect(snapshot.questions.map(({ label, kind, required }) => [label, kind, required])).toEqual([
      ["First name", "text", true],
      ["Preferred office", "select", false],
      ["What is your proficiency level in English?", "select", true],
      ["Will you require sponsorship?", "radio", true],
      ["Open to relocation", "checkbox", false],
      ["Earliest start date", "date", true],
      ["Résumé / CV", "file", true],
    ]);
    expect(snapshot.questions.find((q) => q.kind === "radio")?.options).toEqual(["No", "Yes"]);
  });

  it("fills through the engine and records success after observed confirmation", async () => {
    const { result, actuator, decideSubmit } = replay();
    expect(await result).toMatchObject({
      status: "submitted", confirmation: "Thank you for applying!", resumeUsed: "example-cv", submitAttempted: true,
    });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(actuator.visited).toEqual(["form", "options", "filled", "confirmation"]);
    expect(actuator.performed.map((action) => [action.type, action.questionId])).toEqual([
      ["type", "firstname"], ["select-native", "office"], ["click", "input_language_input"],
      ["click-option", "input_language_input"], ["click-option", "sponsorship"], ["check", "relocation"],
      ["type", "start"], ["upload", "upload"], ["click", ""],
    ]);
    expect(actuator.performed).toContainEqual(expect.objectContaining({ questionId: "sponsorship", optionText: "Yes" }));
  });

  it.each(["", "2027-02-29"])("parks an unanswerable required date (%j) before filling", async (date) => {
    const { result, actuator, decideSubmit, onNeedsAnswer } = replay({ date });
    expect(await result).toMatchObject({ status: "needs-answer", submitAttempted: false });
    expect(onNeedsAnswer).toHaveBeenCalledWith(expect.objectContaining({ label: "Earliest start date", required: true }), expect.anything());
    expect(actuator.performed).toEqual([]);
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("returns needs-human when a challenge appears after submit, ahead of confirmation", async () => {
    const { result } = replay({ outcome: "verification" });
    expect(await result).toMatchObject({ status: "needs-human", submitAttempted: true, reasons: ["human verification required: recaptcha"] });
    expect((await result).confirmation).toBeUndefined();
  });
});
