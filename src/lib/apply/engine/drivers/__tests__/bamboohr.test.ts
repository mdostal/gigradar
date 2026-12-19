import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";
import type { ResolvedAnswer } from "../../types.js";
import { bambooHrDriver } from "../bamboohr.js";

const URL_POSTING = "https://exampleobservatory.bamboohr.com/careers/42";
const fixture = (name: string) => readFileSync(new URL(`../__fixtures__/bamboohr/${name}.html`, import.meta.url), "utf8");
const form = fixture("application");
const open = form.replace('id="authorization-menu" class="fab-MenuList" role="listbox" hidden', 'id="authorization-menu" class="fab-MenuList" role="listbox"');
const filled = form
  .replace('name="firstName" type="text"', 'name="firstName" type="text" value="Avery"')
  .replace('name="email" type="email"', 'name="email" type="email" value="avery@example.org"')
  .replace('<span class="fab-SelectToggle__content">–Select–</span></button>\n        <input type="hidden" name="customQuestions[12]" value="">',
    '<span class="fab-SelectToggle__content">Yes</span></button>\n        <input type="hidden" name="customQuestions[12]" value="2">');

function replay({ outcome = "confirmation", handOff }: { outcome?: string; handOff?: () => boolean } = {}) {
  const actuator = createFixtureActuator({
    states: {
      posting: fixture("posting"),
      form,
      open,
      filled,
      confirmation: fixture("confirmation"),
      challenge: fixture("recaptcha-challenge"),
      refused: fixture("recaptcha-refused"),
    },
    initial: "posting",
    checkSelectors: true,
    transition(_state, action) {
      if (action.type === "click" && action.selector === '[id="applyButton"]') return "form";
      if (action.type === "click" && action.selector === '[id="submitApplication"]') return outcome;
      if (action.type === "click") return "open";
      if (action.type === "click-option") return "filled";
      return undefined;
    },
  });
  const saved = [{ topic: "auth", question: "Are you legally authorized to work in the United States?", answer: "Yes" }];
  const decideSubmit = vi.fn(() => ({ allowed: true, reasons: [] }));
  const handOffSpy = vi.fn(handOff ?? (() => false));
  const result = runApplyItem({
    gigKey: "bamboohr:exampleobservatory:42",
    url: URL_POSTING,
    resume: { id: "example-cv", fileRef: "/fixtures/avery-example.pdf" },
  }, {
    resolveDriver: resolveAtsDriver,
    actuator,
    knowledge: { profile: { firstName: "Avery", email: "avery@example.org" }, recall: () => saved },
    decideSubmit,
    handOff: handOffSpy,
    settle: { attempts: 1 },
  });
  return { result, actuator, decideSubmit, handOff: handOffSpy };
}

function answer(questionId: string, value: string, values?: string[]): ResolvedAnswer {
  const question = bambooHrDriver.snapshot(form, URL_POSTING).questions.find((q) => q.id === questionId);
  if (!question) throw new Error(`no question ${questionId}`);
  return { question, value, ...(values ? { values } : {}), source: "answer:test" };
}

describe("BambooHR careers driver", () => {
  registerBuiltinAtsDrivers();

  it("recognises only *.bamboohr.com/careers/<id> pages", () => {
    expect(resolveAtsDriver(URL_POSTING)?.id).toBe("bamboohr");
    expect(resolveAtsDriver("https://exampleobservatory.bamboohr.com/careers/42/")?.id).toBe("bamboohr");
    expect(resolveAtsDriver("https://exampleobservatory.bamboohr.com/careers/42?source=example")?.id).toBe("bamboohr");
    expect(bambooHrDriver.matches("https://exampleobservatory.bamboohr.com/careers")).toBe(false);
    expect(bambooHrDriver.matches("https://exampleobservatory.bamboohr.com/careers/list")).toBe(false);
    expect(bambooHrDriver.matches("https://bamboohr.com/careers/42")).toBe(false);
    expect(bambooHrDriver.matches("https://exampleobservatory.bamboohr.com.example.org/careers/42")).toBe(false);
  });

  it("reads the posting as a step behind its Apply button", () => {
    expect(bambooHrDriver.snapshot(fixture("posting"), URL_POSTING)).toMatchObject({
      state: "form", step: "posting", questions: [], advance: { selector: '[id="applyButton"]' },
    });
  });

  it("reads custom dropdowns as single selects unless the widget allows several", () => {
    const snap = bambooHrDriver.snapshot(form, URL_POSTING);
    expect(snap).toMatchObject({ state: "form", step: "application", submit: { selector: '[id="submitApplication"]' } });
    expect(snap.humanVerification).toBeUndefined();
    expect(snap.questions.map(({ id, label, kind, required, control }) => [id, label, kind, required, control])).toEqual([
      ["firstName", "First Name", "text", true, "native"],
      ["email", "Email", "email", true, "native"],
      ["customQuestions[12]", "Are you legally authorized to work in the United States?", "select", true, "bamboohr-select"],
      ["customQuestions[13]", "Which offices would you consider?", "multiselect", false, "bamboohr-select"],
      ["resumeFileId", "Resume", "file", true, "native"],
    ]);
    const auth = snap.questions[2];
    expect(auth?.options).toBeUndefined();
    expect(auth?.currentValue).toBeUndefined();
    const opened = bambooHrDriver.snapshot(open, URL_POSTING).questions[2];
    expect(opened?.options).toEqual(["No", "Yes"]);
    expect(bambooHrDriver.snapshot(filled, URL_POSTING).questions[2]?.currentValue).toBe("Yes");
  });

  it("plans one real click on the option with the wanted visible text, never a select-all", () => {
    const snap = bambooHrDriver.snapshot(form, URL_POSTING);
    expect(bambooHrDriver.plan(snap, [answer("customQuestions[12]", "Yes")])).toEqual([
      { type: "click", questionId: "customQuestions[12]", selector: '[id="authorization-toggle"]' },
      {
        type: "click-option", questionId: "customQuestions[12]", selector: '[id="authorization-menu"]',
        optionSelector: '[role="option"]', optionText: "Yes",
      },
    ]);
    expect(() => bambooHrDriver.plan(snap, [answer("customQuestions[12]", "No; Yes", ["No", "Yes"])])).toThrow(/takes one option/);
    const multi = bambooHrDriver.plan(snap, [answer("customQuestions[13]", "North Campus; South Campus", ["North Campus", "South Campus"])]);
    expect(multi.filter((a) => a.type === "click-option").map((a) => a.type === "click-option" && a.optionText)).toEqual(["North Campus", "South Campus"]);
    const done = bambooHrDriver.snapshot(filled, URL_POSTING);
    expect(bambooHrDriver.plan(done, [answer("customQuestions[12]", "Yes")])).toEqual([]);
  });

  it("fills through the engine and records success only on BambooHR's confirmation", async () => {
    const { result, actuator, decideSubmit } = replay();
    expect(await result).toMatchObject({
      status: "submitted", driverId: "bamboohr", confirmation: "Your application was submitted successfully!",
      resumeUsed: "example-cv", submitAttempted: true,
    });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(actuator.visited).toEqual(["posting", "form", "open", "filled", "confirmation"]);
    expect(actuator.performed.map((a) => [a.type, a.questionId])).toEqual([
      ["click", ""], ["type", "firstName"], ["type", "email"], ["click", "customQuestions[12]"],
      ["click-option", "customQuestions[12]"], ["upload", "resumeFileId"], ["click", ""],
    ]);
    expect(actuator.performed.filter((a) => a.type === "click-option")).toEqual([expect.objectContaining({ optionText: "Yes" })]);
  });

  it("is not fooled by a thank-you away from BambooHR or one beside the form", () => {
    expect(() => bambooHrDriver.snapshot(fixture("confirmation"), "https://example.org/careers/42")).toThrow(/not a BambooHR page/);
    const beside = form.replace("</form>", "</form><h2>Thank you for applying!</h2>");
    expect(bambooHrDriver.snapshot(beside, URL_POSTING).state).toBe("form");
  });

  it.each(["challenge", "refused"])("reports a reCAPTCHA on submit (%s) as needs-human and hands the open page over, without retrying", async (outcome) => {
    const { result, actuator, handOff } = replay({ outcome, handOff: () => true });
    const done = await result;
    expect(done).toMatchObject({ status: "needs-human", submitAttempted: true, humanVerification: { kind: "recaptcha" } });
    expect(done.confirmation).toBeUndefined();
    expect(handOff).toHaveBeenCalledOnce();
    expect(actuator.closed).toBe(0);
    expect(actuator.performed.filter((a) => a.type === "click" && a.selector === '[id="submitApplication"]')).toHaveLength(1);
  });

  it("treats a checkbox reCAPTCHA as a person's job but ignores the invisible badge", () => {
    expect(bambooHrDriver.snapshot(form, URL_POSTING).state).toBe("form");
    const checkbox = form.replace('data-size="invisible"></div>', "></div>");
    expect(bambooHrDriver.snapshot(checkbox, URL_POSTING)).toMatchObject({ state: "human-verification", humanVerification: { kind: "recaptcha" } });
  });

  it("reads a closed posting", () => {
    expect(bambooHrDriver.snapshot(fixture("closed"), URL_POSTING).state).toBe("closed");
  });
});
