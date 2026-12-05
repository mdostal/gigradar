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

const SUBMIT: FillAction = { type: "click", questionId: "", selector: '[id="application-form"] [type="submit"]' };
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

  it.each([
    "https://careers.example.com/open-roles/staff-platform-engineer",
    "https://greenhouse.io.example.com/jobs/1",
    "not a url",
    // gh_jid on another ATS's own host is that ATS's page, and only web pages can be opened.
    "https://jobs.lever.co/examplerobotics/abc?gh_jid=4000001",
    "https://examplerobotics.wd5.myworkdayjobs.com/careers/job/1?gh_jid=4000001",
    "ftp://boards.greenhouse.io/examplerobotics/jobs/4000001",
    "javascript:alert(1)//boards.greenhouse.io/?gh_jid=1",
    "file:///srv/pages/form.html?gh_jid=4000001",
  ])(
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

  it("reads the confirmation page, keeping only its heading", () => {
    const snapshot = greenhouseDriver.snapshot(fixture("confirmation"), `${URL_FORM}/confirmation`);
    expect(snapshot.state).toBe("confirmation");
    expect(snapshot.confirmationText).toBe("Thank you for applying.");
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

const doc = (body: string): string => `<!DOCTYPE html><html><body>${body}</body></html>`;
const CHALLENGE = '<div style="visibility: visible"><iframe title="recaptcha challenge expires in two minutes" src="https://www.google.com/recaptcha/enterprise/bframe?k=fixture"></iframe></div>';

describe("greenhouseDriver.snapshot: a confirmation is only a confirmation", () => {
  it("does not take a confirm-your-details step on another form for a confirmation", () => {
    const html = doc('<form id="job_app_form"><div class="confirmation">Please confirm your details</div><button type="submit">Continue</button></form>');
    expect(() => greenhouseDriver.snapshot(html, URL_FORM)).toThrow(/greenhouse: no application form/);
  });

  it("does not take a thank-you heading for a confirmation while a submit control remains", () => {
    const html = doc('<h1>Thank you for applying</h1><form id="step-two"><input type="submit" value="Finish" /></form>');
    expect(() => greenhouseDriver.snapshot(html, URL_FORM)).toThrow(/greenhouse: no application form/);
  });

  it("reports a visible challenge frame before a thank-you heading", () => {
    const snapshot = greenhouseDriver.snapshot(doc(`<h1>Thank you for applying</h1>${CHALLENGE}`), URL_FORM);
    expect(snapshot).toMatchObject({ state: "human-verification", humanVerification: { kind: "recaptcha" } });
  });

  it("reports a security-code prompt before a confirmation element", () => {
    const html = doc('<div id="application_confirmation">Thank you for applying.</div><input id="security-input-0" type="text" maxlength="1" />');
    expect(greenhouseDriver.snapshot(html, URL_FORM)).toMatchObject({ state: "human-verification", humanVerification: { kind: "security-code" } });
  });

  it.each([
    ['<div id="application_confirmation" style="display: none">Thank you for applying.</div>'],
    ['<div id="application_confirmation" hidden>Thank you for applying.</div>'],
    ['<div aria-hidden="true"><h1>Thank you for applying</h1></div>'],
    ['<template><div id="application_confirmation">Thank you for applying.</div></template>'],
  ])("ignores a confirmation that is not shown: %s", (hidden) => {
    expect(() => greenhouseDriver.snapshot(doc(hidden), URL_FORM)).toThrow(/greenhouse: no application form/);
    expect(greenhouseDriver.snapshot(fixture("application-form").replace("</body>", `${hidden}</body>`), URL_FORM).state).toBe("form");
  });

  it("names the iframe to open when the form is embedded from another origin", () => {
    const html = doc('<h1>Staff Platform Engineer</h1><div id="grnhse_app"><iframe id="grnhse_iframe" src="https://boards.greenhouse.io/embed/job_app?for=examplerobotics&amp;token=4000001"></iframe></div>');
    expect(() => greenhouseDriver.snapshot(html, "https://careers.example.com/roles/7?gh_jid=4000001")).toThrow(
      "greenhouse: embedded Greenhouse form: open the iframe URL https://boards.greenhouse.io/embed/job_app?for=examplerobotics&token=4000001 directly",
    );
  });
});

describe("greenhouseDriver.snapshot: labels, required markers and odd controls", () => {
  const form = (inner: string): string => doc(`<form id="application-form">${inner}<button type="submit">Submit application</button></form>`);
  const questions = (inner: string) => greenhouseDriver.snapshot(form(inner), URL_FORM).questions;

  it("stops the label at the required marker and leaves out the help text after it", () => {
    const [question] = questions('<label for="li">LinkedIn * <span>Paste the full profile address</span></label><input id="li" type="text" />');
    expect(question).toMatchObject({ label: "LinkedIn", required: true });
  });

  it("reads a marker in its own element, a leading marker, and (required)", () => {
    const read = questions(
      '<label for="a">Team size<abbr title="required">*</abbr><span class="help-text">people you managed</span></label><input id="a" type="text" />' +
        '<label for="b">* Notice period</label><input id="b" type="text" />' +
        '<label for="c">Start date (required)</label><input id="c" type="text" />' +
        '<label for="d">Pronouns <span class="field-hint">optional</span></label><input id="d" type="text" />' +
        '<label for="e">Current employer</label><input id="e" type="text" aria-required="true" />',
    );
    expect(read.map((q) => [q.label, q.required])).toEqual([
      ["Team size", true],
      ["Notice period", true],
      ["Start date", true],
      ["Pronouns", false],
      ["Current employer", true],
    ]);
  });

  it("reads each unrelated checkbox in one fieldset as its own question, with consents as consents", () => {
    const html =
      "<fieldset><legend>Before you submit</legend>" +
      '<input type="checkbox" id="policy" name="policy" required /><label for="policy">I agree to the Example Robotics privacy policy</label>' +
      '<input type="checkbox" id="pool" name="pool" /><label for="pool">Keep me in mind for future roles</label>' +
      "</fieldset>";
    const read = questions(html);
    expect(read.map((q) => [q.id, q.label, q.kind, q.required, q.selector])).toEqual([
      ["policy", "I agree to the Example Robotics privacy policy", "consent", true, '[id="policy"]'],
      ["pool", "Keep me in mind for future roles", "checkbox", false, '[id="pool"]'],
    ]);

    const saved = [{ topic: "privacy", question: "I agree to the Example Robotics privacy policy", answer: "Yes" }];
    const { consents } = resolveAnswers(read, { profile: {}, recall: () => saved });
    expect(consents).toEqual([{ questionId: "policy", text: "I agree to the Example Robotics privacy policy", decision: "given", source: "answer:privacy" }]);
  });

  it("addresses a required input that has a name but no id", () => {
    const [question] = questions('<label>Referral code *<input type="text" name="referral_code" /></label>');
    expect(question).toMatchObject({ id: "referral_code", label: "Referral code", required: true, selector: '[name="referral_code"]' });
  });

  it("throws on a required input it cannot address, and skips an optional one", () => {
    expect(() => questions('<label>Referral code *<input type="text" /></label>')).toThrow(/greenhouse: cannot address required control.*Referral code/);
    expect(questions('<label>Referral code<input type="text" /></label>')).toEqual([]);
  });

  it("reads required radios in a labelled radiogroup outside any fieldset", () => {
    const html =
      '<div id="relocate-label">Are you willing to relocate?*</div><div role="radiogroup" aria-labelledby="relocate-label" aria-required="true">' +
      '<label><input type="radio" name="relocate" value="1" /> Yes</label><label><input type="radio" name="relocate" value="0" /> No</label></div>';
    expect(questions(html)).toEqual([
      { id: "relocate", label: "Are you willing to relocate?", kind: "radio", required: true, options: ["Yes", "No"], control: "radio-group", selector: '[role="radiogroup"]:has([name="relocate"])' },
    ]);
  });

  it("throws on required radios with no question text to read", () => {
    const html = '<input type="radio" name="relocate" id="r1" required /><label for="r1">Yes</label><input type="radio" name="relocate" id="r2" /><label for="r2">No</label>';
    expect(() => questions(html)).toThrow(/greenhouse: cannot address required control/);
  });

  it("reads a required checkbox group whose inputs have no id, and throws when it has no name either", () => {
    const group = (name: string) =>
      `<fieldset><legend>Which shifts can you work?*</legend><label><input type="checkbox" ${name} value="1" /> Days</label><label><input type="checkbox" ${name} value="2" /> Nights</label></fieldset>`;
    expect(questions(group('name="shifts[]"'))).toEqual([
      { id: "shifts[]", label: "Which shifts can you work?", kind: "multiselect", required: true, options: ["Days", "Nights"], control: "checkbox-group", selector: 'fieldset:has([name="shifts[]"])' },
    ]);
    expect(() => questions(group(""))).toThrow(/greenhouse: cannot address required control/);
  });

  it("skips a question the page is hiding", () => {
    expect(questions('<div style="display:none"><label for="x">Hidden follow-up *</label><input id="x" type="text" /></div>')).toEqual([]);
  });

  it("offers no submit action when the form has no submit control", () => {
    const snapshot = greenhouseDriver.snapshot(doc('<form id="application-form"><label for="a">First Name</label><input id="a" type="text" /></form>'), URL_FORM);
    expect(snapshot.state).toBe("form");
    expect(greenhouseDriver.submitAction(snapshot)).toBeNull();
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
  // The work-authorization dropdown renders its menu when clicked (so the option click is checked against
  // real option markup); the page shows the filled state once the last field (the consent) is set.
  const fillThen =
    (afterSubmit: string, afterFill = "filled") =>
    (state: string, action: FillAction): string | undefined => {
      if (state === "form" && action.type === "click" && action.questionId === "question_1004") return "open";
      if (state === "open" && action.type === "click-option") return "form";
      if (state === "form" && action.type === "check") return afterFill;
      if (state === afterFill && isSubmit(action)) return afterSubmit;
      return undefined;
    };

  function setup(actuatorOptions: Partial<FixtureActuatorOptions> = {}, over: Partial<ApplyDeps> = {}) {
    const actuator = createFixtureActuator({
      // Every planned selector must resolve in the fixture the page is showing.
      checkSelectors: true,
      states: {
        form: fixture("application-form"),
        open: fixture("application-form-select-open"),
        filled: fixture("application-form-filled"),
        errors: fixture("application-form-errors"),
        code: fixture("security-code"),
        confirmation: fixture("confirmation"),
        closed: fixture("closed"),
      },
      initial: "form",
      // The page shows the filled state once the last field (the consent) is set, and confirms on submit.
      transition: (state, action) => fillThen("confirmation")(state, action),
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
    expect(actuator.visited).toEqual(["form", "open", "form", "filled", "confirmation"]);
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
    const { deps } = setup({ transition: fillThen("code") });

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
    expect(actuator.visited).toEqual(["form", "open", "form", "filled"]);
  });

  it("fails the attempt on the field errors the form shows after the fill", async () => {
    const { actuator, deps } = setup({ transition: fillThen("confirmation", "errors") });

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

  it("fails, rather than submit, when the option to click is not among the rendered options", async () => {
    const reworded = fixture("application-form-select-open").replace('tabindex="-1">Yes</div>', 'tabindex="-1">Yes, with no restrictions</div>');
    const { actuator, deps } = setup({ states: { form: fixture("application-form"), open: reworded } });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("failed");
    expect(result.reasons[0]).toMatch(/no option "Yes" in \[id="react-select-question_1004-listbox"\] in state "open"/);
    expect(actuator.performed.some(isSubmit)).toBe(false);
  });

  it("reports a closed posting and fills nothing", async () => {
    const { actuator, deps } = setup({ initial: "closed", urlFor: () => "https://job-boards.greenhouse.io/examplerobotics?error=true" });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("closed");
    expect(actuator.performed).toEqual([]);
  });
});

describe("greenhouseDriver.snapshot: a MyGreenhouse profile offer (PANT-1962)", () => {
  const withOffer = (html: string) => html.replace(
    '<form id="application-form"',
    '<div class="mygreenhouse-autofill"><a href="https://my.greenhouse.io/users/sign_in?job=4000001">Autofill with MyGreenhouse</a></div><form id="application-form"',
  );

  it("reports the offer on a form, without signing in or changing the form", () => {
    const plain = greenhouseDriver.snapshot(fixture("application-form"), URL_FORM);
    const offered = greenhouseDriver.snapshot(withOffer(fixture("application-form")), URL_FORM);
    expect(plain.profileReuse).toBeUndefined();
    expect(offered.profileReuse).toEqual({ portal: "mygreenhouse", detail: '"Autofill with MyGreenhouse"' });
    expect({ ...offered, profileReuse: undefined }).toEqual({ ...plain, profileReuse: undefined });
  });

  it("does not take an ordinary Greenhouse board link for an offer", () => {
    for (const name of ["confirmation", "closed", "security-code"]) {
      const url = name === "confirmation" ? `${URL_FORM}/confirmation` : URL_FORM;
      expect(greenhouseDriver.snapshot(fixture(name), url).profileReuse, name).toBeUndefined();
    }
  });

  it("carries the offer onto the run's result, even when the run stops on the page", async () => {
    const deps: ApplyDeps = {
      resolveDriver: (url) => (greenhouseDriver.matches(url) ? greenhouseDriver : undefined),
      actuator: createFixtureActuator({ states: { code: withOffer(fixture("security-code")) }, initial: "code" }),
      knowledge: knowledge(),
      decideSubmit: () => ({ allowed: false, reasons: ["test"] }),
      settle: { attempts: 1, delayMs: 0, sleep: async () => {} },
    };
    const result = await runApplyItem(ITEM, deps);
    expect(result.status).toBe("needs-human");
    expect(result.profileReuse).toEqual({ portal: "mygreenhouse", detail: '"Autofill with MyGreenhouse"' });
  });
});
