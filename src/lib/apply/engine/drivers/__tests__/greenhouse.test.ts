import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { resolveAnswers, type ApplyKnowledge } from "../../answers.js";
import { runApplyItem, type ApplyDeps, type ApplyItem } from "../../run.js";
import { createFixtureActuator, type FixtureActuatorOptions } from "../../testing/fixture-actuator.js";
import type { FillAction, FormQuestion } from "../../types.js";
import { greenhouseDriver } from "../greenhouse.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "greenhouse");
const fixture = (name: string): string => readFileSync(path.join(FIXTURES, `${name}.html`), "utf8");

const URL_FORM = "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001";
const AUTH = "Are you legally authorized to work in the United States?";
const VISA = "Will you now or in the future require visa sponsorship?";
const WHY = "Why do you want to work at Example Robotics?";
const SALARY = "What are your salary expectations in USD? (numbers only)";
const LANGUAGES = "Which of these languages have you used in production?";
const OFFICES = "Which of our offices could you work from?";
const PRIVACY = "Candidate privacy I agree to the Example Robotics candidate privacy policy";
const WHY_ANSWER = "I have run warehouse automation platforms for six years and want to do it at robot scale.";

const SAVED = [
  { topic: "work-authorization", question: AUTH, answer: "Yes" },
  { topic: "visa-sponsorship", question: VISA, answer: "No" },
  { topic: "why-example-robotics", question: WHY, answer: WHY_ANSWER },
  { topic: "salary-expectation", question: SALARY, answer: "$185,000" },
  { topic: "production-languages", question: LANGUAGES, answer: "Go; TypeScript" },
  { topic: "offices", question: OFFICES, answer: "Remote only" },
  { topic: "example-robotics-privacy", question: PRIVACY, answer: "Yes" },
];

function knowledge(saved = SAVED): ApplyKnowledge {
  return {
    profile: {
      firstName: "Alex",
      lastName: "Rivera",
      email: "alex@example.com",
      phone: "+1 555 0100",
      linkedin: "https://www.linkedin.com/in/alex-rivera-example",
    },
    recall: () => saved,
  };
}

const ITEM: ApplyItem = {
  gigKey: "greenhouse:4000001",
  url: URL_FORM,
  company: "Example Robotics",
  role: "Staff Platform Engineer",
  resume: { id: "resume-platform", fileRef: "/files/alex-rivera-resume.pdf" },
};

const SUBMIT: FillAction = { type: "click", questionId: "", selector: 'form[id^="application"] [type="submit"]' };
const isSubmit = (a: FillAction) => a.type === "click" && a.selector === SUBMIT.selector;

describe("greenhouseDriver.matches", () => {
  it.each([
    "https://boards.greenhouse.io/examplerobotics/jobs/4000001",
    "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001",
    "https://job-boards.eu.greenhouse.io/examplerobotics/jobs/4000001",
    "https://careers.example.com/open-roles/staff-platform-engineer?gh_jid=4000001",
  ])("recognises %s", (url) => {
    expect(greenhouseDriver.matches(url)).toBe(true);
  });

  it.each(["https://careers.example.com/open-roles/staff-platform-engineer", "https://greenhouse.io.example.com/jobs/1", "not a url"])(
    "does not recognise %s",
    (url) => {
      expect(greenhouseDriver.matches(url)).toBe(false);
    },
  );
});

describe("greenhouseDriver.snapshot: the application form", () => {
  const snapshot = greenhouseDriver.snapshot(fixture("application-form"), URL_FORM);
  const byId = (id: string): FormQuestion | undefined => snapshot.questions.find((q) => q.id === id);

  it("reads the page as a form with no errors and no challenge (the reCAPTCHA badge is not one)", () => {
    expect(snapshot).toMatchObject({ driverId: "greenhouse", url: URL_FORM, state: "form", errors: [] });
    expect(snapshot.humanVerification).toBeUndefined();
  });

  it("reads every question with its verbatim label, kind and required flag, in page order", () => {
    expect(snapshot.questions.map((q) => [q.id, q.label, q.kind, q.required])).toEqual([
      ["first_name", "First Name", "text", true],
      ["last_name", "Last Name", "text", true],
      ["email", "Email", "email", true],
      ["phone", "Phone", "tel", false],
      ["resume", "Resume/CV", "file", true],
      ["cover_letter", "Cover Letter", "file", false],
      ["question_1001", "LinkedIn Profile", "text", false],
      ["question_1002", WHY, "textarea", true],
      ["question_1003", SALARY, "text", true],
      ["question_1004", AUTH, "select", true],
      ["question_1005", VISA, "select", true],
      ["question_1006", LANGUAGES, "multiselect", false],
      ["question_1007[]_2001", OFFICES, "multiselect", false],
      ["gdpr_demographic_data_consent_given", PRIVACY, "consent", true],
      ["gender", "Gender", "select", false],
    ]);
  });

  it("reads format rules: digits-only and maxLength", () => {
    expect(byId("question_1003")?.format).toEqual({ digitsOnly: true, maxLength: 12 });
    expect(byId("question_1002")?.format).toEqual({ maxLength: 1000 });
  });

  it("reads a closed react-select with no options yet, and a checkbox group with its option texts", () => {
    expect(byId("question_1004")).toMatchObject({ control: "react-select", selector: '.select__control:has([id="question_1004"])' });
    expect(byId("question_1004")?.options).toBeUndefined();
    expect(byId("question_1007[]_2001")).toMatchObject({
      control: "checkbox-group",
      options: ["Austin", "Denver", "Remote only"],
      selector: 'fieldset:has([id="question_1007[]_2001"])',
    });
  });

  it("reads the options once a react-select has been opened", () => {
    const opened = greenhouseDriver.snapshot(fixture("application-form-select-open"), URL_FORM);
    expect(opened.questions.find((q) => q.id === "question_1004")?.options).toEqual(["Yes", "No"]);
    expect(opened.questions.find((q) => q.id === "question_1005")?.options).toBeUndefined();
  });

  it("reads back what the form holds after a fill", () => {
    const filled = greenhouseDriver.snapshot(fixture("application-form-filled"), URL_FORM);
    const value = (id: string) => filled.questions.find((q) => q.id === id)?.currentValue;
    expect(value("question_1004")).toBe("Yes");
    expect(value("question_1005")).toBe("No");
    expect(value("question_1006")).toBe("Go; TypeScript");
    expect(value("question_1007[]_2001")).toBe("Remote only");
    expect(value("gdpr_demographic_data_consent_given")).toBe("checked");
    expect(value("question_1003")).toBe("185000");
    expect(filled.errors).toEqual([]);
  });
});

describe("greenhouseDriver.snapshot: other page states", () => {
  it("reads displayed field errors, each with its field's label", () => {
    const snapshot = greenhouseDriver.snapshot(fixture("application-form-errors"), URL_FORM);
    expect(snapshot.state).toBe("form");
    expect(snapshot.errors).toEqual(["Email: Enter a valid email address.", `${VISA}: This field is required.`]);
  });

  it("reads the emailed security-code prompt as human verification, without the email address", () => {
    const snapshot = greenhouseDriver.snapshot(fixture("security-code"), URL_FORM);
    expect(snapshot).toMatchObject({ state: "human-verification", humanVerification: { kind: "security-code" }, questions: [] });
    expect(JSON.stringify(snapshot)).not.toContain("alex@example.com");
  });

  it("reads the confirmation page with its text", () => {
    const snapshot = greenhouseDriver.snapshot(fixture("confirmation"), `${URL_FORM}/confirmation`);
    expect(snapshot.state).toBe("confirmation");
    expect(snapshot.confirmationText).toMatch(/^Thank you for applying\. Your application has been received\./);
  });

  it("reads a closed posting", () => {
    const snapshot = greenhouseDriver.snapshot(fixture("closed"), "https://job-boards.greenhouse.io/examplerobotics?error=true");
    expect(snapshot).toMatchObject({ state: "closed", questions: [] });
  });

  it.each([
    ["recaptcha", '<iframe title="recaptcha challenge expires in two minutes" src="https://www.google.com/recaptcha/enterprise/bframe?k=fixture"></iframe>'],
    ["hcaptcha", '<iframe title="Main content of the hCaptcha challenge" src="https://newassets.hcaptcha.com/captcha/v1/fixture/static/hcaptcha.html#frame=challenge"></iframe>'],
  ] as const)("reads a visible %s challenge frame as human verification", (kind, frame) => {
    const html = fixture("application-form-filled").replace("</body>", `<div style="visibility: visible; position: absolute;">${frame}</div></body>`);
    expect(greenhouseDriver.snapshot(html, URL_FORM)).toMatchObject({ state: "human-verification", humanVerification: { kind } });
  });

  it("throws on a page it does not understand instead of guessing a state", () => {
    expect(() => greenhouseDriver.snapshot("<html><body><h1>Example Robotics careers</h1></body></html>", URL_FORM)).toThrow(/greenhouse: no application form/);
  });
});

describe("greenhouseDriver.plan", () => {
  const snapshot = greenhouseDriver.snapshot(fixture("application-form"), URL_FORM);
  const resolution = resolveAnswers(snapshot.questions, { ...knowledge(), resumes: { resume: ITEM.resume } });
  const actions = greenhouseDriver.plan(snapshot, resolution.resolved);

  it("plans the whole form from saved answers", () => {
    expect(resolution.unanswered.map((q) => q.label)).toEqual(["Cover Letter", "Gender"]);
    expect(actions).toEqual([
      { type: "type", questionId: "first_name", selector: '[id="first_name"]', value: "Alex" },
      { type: "type", questionId: "last_name", selector: '[id="last_name"]', value: "Rivera" },
      { type: "type", questionId: "email", selector: '[id="email"]', value: "alex@example.com" },
      { type: "type", questionId: "phone", selector: '[id="phone"]', value: "+1 555 0100" },
      { type: "upload", questionId: "resume", selector: '[id="resume"]', fileRef: "/files/alex-rivera-resume.pdf" },
      { type: "type", questionId: "question_1001", selector: '[id="question_1001"]', value: "https://www.linkedin.com/in/alex-rivera-example" },
      { type: "type", questionId: "question_1002", selector: '[id="question_1002"]', value: WHY_ANSWER },
      { type: "type", questionId: "question_1003", selector: '[id="question_1003"]', value: "185000" },
      { type: "click", questionId: "question_1004", selector: '.select__control:has([id="question_1004"])' },
      { type: "click-option", questionId: "question_1004", selector: '[id="react-select-question_1004-listbox"]', optionText: "Yes" },
      { type: "click", questionId: "question_1005", selector: '.select__control:has([id="question_1005"])' },
      { type: "click-option", questionId: "question_1005", selector: '[id="react-select-question_1005-listbox"]', optionText: "No" },
      { type: "click", questionId: "question_1006", selector: '.select__control:has([id="question_1006"])' },
      { type: "click-option", questionId: "question_1006", selector: '[id="react-select-question_1006-listbox"]', optionText: "Go" },
      { type: "click", questionId: "question_1006", selector: '.select__control:has([id="question_1006"])' },
      { type: "click-option", questionId: "question_1006", selector: '[id="react-select-question_1006-listbox"]', optionText: "TypeScript" },
      { type: "click-option", questionId: "question_1007[]_2001", selector: 'fieldset:has([id="question_1007[]_2001"])', optionText: "Remote only" },
      { type: "check", questionId: "gdpr_demographic_data_consent_given", selector: '[id="gdpr_demographic_data_consent_given"]', checked: true },
    ]);
  });

  it("never plans a react-select as a typed value: only an opening click then a click on the option text", () => {
    const selects = new Set(snapshot.questions.filter((q) => q.control === "react-select").map((q) => q.id));
    const forSelects = actions.filter((a) => selects.has(a.questionId));
    expect(forSelects.length).toBeGreaterThan(0);
    expect(forSelects.every((a) => a.type === "click" || a.type === "click-option")).toBe(true);
  });

  it("formats a digits-only field to plain digits", () => {
    expect(actions.find((a) => a.questionId === "question_1003")).toMatchObject({ type: "type", value: "185000" });
  });

  it("does not click an option the form already shows as chosen", () => {
    const filled = greenhouseDriver.snapshot(fixture("application-form-filled"), URL_FORM);
    const again = greenhouseDriver.plan(filled, resolveAnswers(filled.questions, knowledge()).resolved);
    expect(again.filter((a) => a.type === "click" || a.type === "click-option")).toEqual([]);
  });

  it("offers the form's submit button, and nothing to submit on a page that is not a form", () => {
    expect(greenhouseDriver.submitAction(snapshot)).toEqual(SUBMIT);
    expect(greenhouseDriver.submitAction(greenhouseDriver.snapshot(fixture("confirmation"), URL_FORM))).toBeNull();
  });
});

describe("runApplyItem over Greenhouse fixtures", () => {
  function setup(actuatorOptions: Partial<FixtureActuatorOptions> = {}, over: Partial<ApplyDeps> = {}) {
    const actuator = createFixtureActuator({
      states: {
        form: fixture("application-form"),
        filled: fixture("application-form-filled"),
        errors: fixture("application-form-errors"),
        code: fixture("security-code"),
        confirmation: fixture("confirmation"),
        closed: fixture("closed"),
      },
      initial: "form",
      // The page shows the filled state once the last field (the consent) is set, and confirms on submit.
      transition: (state, action) => {
        if (state === "form" && action.type === "check") return "filled";
        if (state === "filled" && isSubmit(action)) return "confirmation";
        return undefined;
      },
      ...actuatorOptions,
    });
    const deps: ApplyDeps = {
      resolveDriver: (url) => (greenhouseDriver.matches(url) ? greenhouseDriver : undefined),
      actuator,
      knowledge: knowledge(),
      decideSubmit: () => ({ allowed: true, reasons: [] }),
      settle: { attempts: 2, delayMs: 0, sleep: async () => {} },
      ...over,
    };
    return { actuator, deps };
  }

  it("fills the form, submits and reports the observed confirmation", async () => {
    const { actuator, deps } = setup();

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("submitted");
    expect(result.confirmation).toMatch(/^Thank you for applying\./);
    expect(result.driverId).toBe("greenhouse");
    expect(result.resumeUsed).toBe("resume-platform");
    expect(result.consents).toEqual([
      { questionId: "gdpr_demographic_data_consent_given", text: PRIVACY, decision: "given", source: "answer:example-robotics-privacy" },
    ]);
    expect(actuator.performed).toHaveLength(19);
    expect(actuator.performed.at(-1)).toEqual(SUBMIT);
    expect(actuator.visited).toEqual(["form", "filled", "confirmation"]);
  });

  it("stops at a required question with no saved answer, naming it verbatim", async () => {
    const needs = vi.fn();
    const withoutVisa = SAVED.filter((a) => a.topic !== "visa-sponsorship");
    const { actuator, deps } = setup({}, { knowledge: knowledge(withoutVisa), onNeedsAnswer: needs });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("needs-answer");
    expect(result.reasons).toEqual([`required question has no saved answer: "${VISA}"`]);
    expect(needs).toHaveBeenCalledTimes(1);
    expect((needs.mock.calls[0]?.[0] as FormQuestion).label).toBe(VISA);
    expect(actuator.performed).toEqual([]);
  });

  it("does not borrow the work-authorization answer for the sponsorship question", async () => {
    const onlyAuth = SAVED.filter((a) => a.topic !== "visa-sponsorship").map((a) =>
      a.topic === "work-authorization" ? { ...a, topic: "visa-work-authorization" } : a,
    );
    const { deps } = setup({}, { knowledge: knowledge(onlyAuth) });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("needs-answer");
    expect(result.unanswered.map((q) => q.label)).toContain(VISA);
  });

  it("reports an emailed security code after submit as needs-human, not success or failure", async () => {
    const { deps } = setup({
      transition: (state, action) => (state === "form" && action.type === "check" ? "filled" : state === "filled" && isSubmit(action) ? "code" : undefined),
    });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({
      status: "needs-human",
      reasons: ["human verification required: security-code (emailed verification code)"],
      submitAttempted: true,
    });
    expect(result.confirmation).toBeUndefined();
  });

  it("fills but performs no submit action when the submit decision says no", async () => {
    const { actuator, deps } = setup({}, { decideSubmit: () => ({ allowed: false, reasons: ["submit policy: manual"] }) });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "filled", reasons: ["submit policy: manual"], submitAttempted: false });
    expect(actuator.performed).toHaveLength(18);
    expect(actuator.performed.some(isSubmit)).toBe(false);
    expect(actuator.visited).toEqual(["form", "filled"]);
  });

  it("fails the attempt on the field errors the form shows after the fill", async () => {
    const { actuator, deps } = setup({ transition: (state, action) => (state === "form" && action.type === "check" ? "errors" : undefined) });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("failed");
    expect(result.reasons).toEqual([
      "Email: Enter a valid email address.",
      `${VISA}: This field is required.`,
      '"Email": the value held is not the saved answer',
      `fill did not take: "${VISA}"`,
    ]);
    expect(actuator.performed.some(isSubmit)).toBe(false);
  });

  it("fails when a react-select does not show the chosen option after the clicks", async () => {
    const { deps } = setup({ transition: () => undefined });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("failed");
    expect(result.reasons).toContain(`fill did not take: "${AUTH}"`);
    expect(result.reasons).toContain('fill did not take: "First Name"');
  });

  it("reports a closed posting and fills nothing", async () => {
    const { actuator, deps } = setup({ initial: "closed", urlFor: () => "https://job-boards.greenhouse.io/examplerobotics?error=true" });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("closed");
    expect(actuator.performed).toEqual([]);
  });
});
