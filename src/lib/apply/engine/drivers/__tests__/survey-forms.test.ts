import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator, type FixtureActuator } from "../../testing/fixture-actuator.js";
import type { AtsDriver, FillAction, FormActuator } from "../../types.js";
import { filloutDriver, tallyDriver, typeformDriver } from "../survey-forms.js";

// The fixtures are pages captured from each tool's own public template forms
// (PANT-3128; each file's header says which form and how). The states below
// are those captures; a "-filled" state differs from its capture only in the
// value the engine typed or the option it picked.
const FILLOUT_URL = "https://forms.fillout.com/t/2u9JgnGM8Hus";
const TYPEFORM_URL = "https://form.typeform.com/to/VhUMZzeY";
const TALLY_URL = "https://tally.so/r/mZyO0n";
const HOST_URL = "https://jobs.example.org/fractional-data-lead";

const fixture = (tool: string, name: string) => readFileSync(new URL(`../__fixtures__/${tool}/${name}.html`, import.meta.url), "utf8");
const replaceAll = (html: string, pairs: [string, string][]) => pairs.reduce((out, [from, to]) => {
  if (!out.includes(from)) throw new Error(`fixture has no ${from}`);
  return out.split(from).join(to);
}, html);
/** The page after typing `value` into the input that follows `anchor` (its first `value=""`). */
const setValue = (html: string, anchor: string, value: string) => {
  const at = html.indexOf(anchor);
  const empty = html.indexOf('value=""', at);
  if (at < 0 || empty < 0 || html.indexOf(anchor, at + 1) >= 0) throw new Error(`fixture has no single ${anchor}`);
  return `${html.slice(0, empty)}value="${value}"${html.slice(empty + 'value=""'.length)}`;
};

// The captures were walked as "Ada Lovelace"; Tally and Typeform echo the name into later titles.
const SAVED = [
  { topic: "name", question: "What's your Full Name?", answer: "Ada Lovelace" },
  { topic: "first-name", question: "First things first, what's your first name?", answer: "Ada" },
  { topic: "email", question: "Thanks! We'll send you a confirmation and follow-up. What email address should we use?", answer: "ada@example.org" },
  { topic: "name-tally", question: "Hi! What's your name?", answer: "Ada Lovelace" },
  { topic: "service", question: "What can I help you with Ada Lovelace?", answer: "Web development" },
  { topic: "contact", question: "How can I contact you?", answer: "ada@example.org" },
];

type UploadMode = "instant" | "slow" | "stuck" | "error";

interface Tool {
  driver: AtsDriver;
  url: string;
  mode: UploadMode;
  states: Record<string, string>;
  initial: string;
  /** Where each screen's own Next leads. */
  advance: Record<string, string>;
  /** The screen after the engine answered its questions. */
  filled: Record<string, string>;
}

function uploadStates(states: Record<string, string>, screen: string, html: (name: string) => string): void {
  for (const suffix of ["", "-uploading", "-failed", "-uploaded"]) states[`${screen}${suffix}`] = html(`${screen}${suffix}`);
}

/** Fillout's resume-submission template: Start, five screens, Submit. */
function fillout(mode: UploadMode): Tool {
  const fullName = fixture("fillout", "full-name");
  const states: Record<string, string> = {
    welcome: fixture("fillout", "welcome"),
    "full-name": fullName,
    "full-name-filled": setValue(fullName, 'aria-label="What\'s your Full Name?"', "Ada Lovelace"),
    phone: fixture("fillout", "phone"),
    departments: fixture("fillout", "departments"),
    references: fixture("fillout", "references"),
    volunteer: fixture("fillout", "volunteer"),
    thanks: fixture("fillout", "thanks"),
  };
  uploadStates(states, "resume", (name) => fixture("fillout", name));
  return {
    driver: filloutDriver, url: FILLOUT_URL, mode, states, initial: "welcome",
    advance: { welcome: "full-name", "full-name-filled": "phone", phone: "departments", departments: "resume", "resume-uploaded": "references" },
    filled: { "full-name": "full-name-filled" },
  };
}

/** Typeform's CV template, abridged: welcome, first name, resume, email, consent, Submit. */
function typeform(mode: UploadMode): Tool {
  const firstName = fixture("typeform", "first-name");
  const email = fixture("typeform", "email");
  const states: Record<string, string> = {
    welcome: fixture("typeform", "welcome"),
    "first-name": firstName,
    "first-name-filled": setValue(firstName, 'id="short_text-88fff8bc-dbb1-43e9-af8e-085ed6b374e0-', "Ada"),
    email,
    "email-filled": setValue(email, 'aria-describedby="34927901-6ec1-424c-a6f4-d2ab31c21f84-description"', "ada@example.org"),
    storing: fixture("typeform", "storing"),
    newsletter: fixture("typeform", "newsletter"),
    thanks: fixture("typeform", "thanks"),
  };
  uploadStates(states, "resume", (name) => fixture("typeform", name));
  return {
    driver: typeformDriver, url: TYPEFORM_URL, mode, states, initial: "welcome",
    advance: { welcome: "first-name", "first-name-filled": "resume", "resume-uploaded": "email", "email-filled": "storing" },
    filled: { "first-name": "first-name-filled", email: "email-filled" },
  };
}

/**
 * Tally's freelance-quote template. Its upload asks for "documents"; a job
 * form asks for a resume, which is what the engine uploads, so the resume
 * screen's title says so. That title is the only change to the capture.
 */
const TALLY_RESUME = "Or any documents you'd like to share, such as your resume?";
function tally(mode: UploadMode): Tool {
  const page1 = fixture("tally", "page-1");
  const page2 = fixture("tally", "page-2");
  const contact = fixture("tally", "contact");
  const states: Record<string, string> = {
    "page-1": page1,
    "page-1-filled": setValue(page1, 'id="d51c5ac9-46e7-4b63-94dd-1dd27234316f"', "Ada Lovelace"),
    "page-2": page2,
    // "Web development"
    "page-2-filled": replaceAll(page2, [['id="choice_d6d04ff9-d3a7-4094-baa5-6fab4db6fe59" required', 'id="choice_d6d04ff9-d3a7-4094-baa5-6fab4db6fe59" checked required']]),
    contact,
    "contact-filled": setValue(contact, 'id="f7029a68-cc31-4d1b-a819-d3f568b437c1"', "ada@example.org"),
    "contact-errors": fixture("tally", "contact-errors"),
    thanks: fixture("tally", "thanks"),
  };
  uploadStates(states, "resume", (name) => replaceAll(fixture("tally", name), [["Or any documents you'd like to share?", TALLY_RESUME]]));
  return {
    driver: tallyDriver, url: TALLY_URL, mode, states, initial: "page-1",
    advance: { "page-1-filled": "page-2", "page-2-filled": "resume", "resume-uploaded": "contact" },
    filled: { "page-1": "page-1-filled", "page-2": "page-2-filled", contact: "contact-filled" },
  };
}

function uploadTarget(mode: UploadMode, state: string): string {
  return `${state}-${mode === "instant" ? "uploaded" : mode === "error" ? "failed" : "uploading"}`;
}

/** The state a performed action leads to: the form's own Next, its Submit, an upload, or an answer. */
function next(tool: Tool, state: string, action: FillAction): string | undefined {
  if (action.type === "upload") return uploadTarget(tool.mode, state);
  if (action.questionId === "") {
    const screen = tool.driver.snapshot(tool.states[state] as string, tool.url);
    if (action.selector === screen.submit?.selector) return "thanks";
    if (action.selector === screen.advance?.selector) return tool.advance[state];
    return undefined;
  }
  return tool.filled[state];
}

/**
 * The fixture actuator, except that a "slow" upload finishes after the
 * engine has waited twice: the uploading state then reads as uploaded.
 */
function withUploadClock(actuator: FixtureActuator, states: Record<string, string>, mode: UploadMode, waits: { count: number }): FormActuator {
  return {
    open: (url) => actuator.open(url),
    url: () => actuator.url(),
    perform: (action) => actuator.perform(action),
    close: () => actuator.close(),
    async html() {
      const state = actuator.state;
      if (mode === "slow" && state.endsWith("-uploading") && waits.count >= 2) {
        return states[state.replace(/-uploading$/, "-uploaded")] as string;
      }
      return actuator.html();
    },
  };
}

function replay(tool: Tool, { saved = SAVED, allowed = true, initial = tool.initial } = {}) {
  let slowDone = false;
  const actuator = createFixtureActuator({
    states: tool.states,
    initial,
    checkSelectors: true,
    transition: (state, action) => {
      // Once a slow upload shows as uploaded, the page moves on from there.
      const from = slowDone ? state.replace(/-uploading$/, "-uploaded") : state;
      return next(tool, from, action) ?? (from !== state ? from : undefined);
    },
  });
  const waits = { count: 0 };
  const sleep = vi.fn(async () => {
    waits.count += 1;
    if (tool.mode === "slow" && waits.count >= 2) slowDone = true;
  });
  const decideSubmit = vi.fn(() => ({ allowed, reasons: allowed ? [] : ["submit policy: on-approval"] }));
  const onNeedsAnswer = vi.fn();
  const result = runApplyItem({
    gigKey: "example-board:data-lead",
    url: tool.url,
    resume: { id: "example-cv", fileRef: "/fixtures/ada-lovelace.pdf" },
  }, {
    resolveDriver: resolveAtsDriver,
    actuator: withUploadClock(actuator, tool.states, tool.mode, waits),
    knowledge: { profile: {}, recall: () => saved },
    decideSubmit,
    onNeedsAnswer,
    settle: { attempts: 1, sleep },
    uploadWait: { timeoutMs: 5000, delayMs: 1000 },
  });
  return { result, actuator, decideSubmit, onNeedsAnswer, sleep };
}

const submitOf = (tool: Tool, state: string) => tool.driver.snapshot(tool.states[state] as string, tool.url).submit?.selector;

const TOOLS = [
  {
    name: "Fillout", make: fillout, final: "references",
    resumeLabel: "For us to get to know you better, please upload your resume here:",
    // Fillout's volunteer-signup template: its first screen has required questions.
    required: { initial: "volunteer", label: "What's your name?" },
  },
  {
    name: "Typeform", make: typeform, final: "storing",
    resumeLabel: /^Time to upload your resume, /,
    // Typeform's newsletter form: one required email question.
    required: { initial: "newsletter", label: "Sign up for our newsletter to receive exclusive updates, invitations, and expert tips from our team." },
  },
  {
    name: "Tally", make: tally, final: "contact-filled",
    resumeLabel: TALLY_RESUME,
    required: { initial: "page-1", label: "Hi! What's your name?" },
  },
] as const;

describe("survey-form drivers: routing", () => {
  registerBuiltinAtsDrivers();

  it("routes each tool's form URLs to its driver, and nothing else", () => {
    expect(resolveAtsDriver(FILLOUT_URL)?.id).toBe("fillout");
    expect(resolveAtsDriver("https://exampleco.fillout.com/t/2u9JgnGM8Hus")?.id).toBe("fillout");
    expect(resolveAtsDriver(TYPEFORM_URL)?.id).toBe("typeform");
    expect(resolveAtsDriver("https://exampleco.typeform.com/to/VhUMZzeY")?.id).toBe("typeform");
    expect(resolveAtsDriver(TALLY_URL)?.id).toBe("tally");
    expect(resolveAtsDriver("https://tally.so/embed/mZyO0n?alignLeft=1")?.id).toBe("tally");
    for (const url of [
      "http://tally.so/r/mZyO0n",
      "https://tally.so/pricing",
      "https://tally.so.example.org/r/mZyO0n",
      "https://www.typeform.com/pricing/",
      "https://fillout.com.example.org/t/2u9JgnGM8Hus",
      "https://www.fillout.com/blog",
    ]) expect(resolveAtsDriver(url), url).toBeUndefined();
  });

  it("finds the one form a job page embeds, from the tool's embed snippet", () => {
    expect(filloutDriver.matches(HOST_URL, fixture("fillout", "embed-host"))).toBe(true);
    expect(filloutDriver.embeddedFormUrl?.(fixture("fillout", "embed-host"), HOST_URL)).toBe(FILLOUT_URL);
    expect(typeformDriver.embeddedFormUrl?.(fixture("typeform", "embed-host"), HOST_URL)).toBe(TYPEFORM_URL);
    expect(tallyDriver.embeddedFormUrl?.(fixture("tally", "embed-host"), HOST_URL))
      .toBe("https://tally.so/embed/mZyO0n?alignLeft=1&hideTitle=1&transparentBackground=1&dynamicHeight=1");
    // A page with no form of the tool's, or one already on the form, is not an embed.
    expect(tallyDriver.matches(HOST_URL, fixture("fillout", "embed-host"))).toBe(false);
    expect(filloutDriver.embeddedFormUrl?.(fixture("fillout", "full-name"), FILLOUT_URL)).toBeUndefined();
    // An embed id that is not a form id, or a URL that is not https, is refused.
    expect(filloutDriver.embeddedFormUrl?.('<div data-fillout-id="../../evil"></div>', HOST_URL)).toBeUndefined();
    expect(tallyDriver.embeddedFormUrl?.('<iframe data-tally-src="http://tally.so/embed/x1"></iframe>', HOST_URL)).toBeUndefined();
    // Two different forms on one page: which one is the application is not known.
    expect(typeformDriver.embeddedFormUrl?.('<div data-tf-live="formA1"></div><div data-tf-live="formB2"></div>', HOST_URL)).toBeUndefined();
  });
});

describe("survey-form drivers: reading a screen", () => {
  it("reads Fillout's current page only, verbatim, with its own Next and Submit", () => {
    // Start screen: no question, a Start button; the hidden preloaded pages are not read.
    expect(filloutDriver.snapshot(fixture("fillout", "welcome"), FILLOUT_URL)).toMatchObject({ state: "form", questions: [] });
    expect(filloutDriver.snapshot(fixture("fillout", "welcome"), FILLOUT_URL).advance).toBeDefined();

    const volunteer = filloutDriver.snapshot(fixture("fillout", "volunteer"), FILLOUT_URL);
    expect(volunteer.questions.map(({ label, kind, required }) => [label, kind, required])).toEqual([
      ["What's your name?", "text", true],
      ["What is your email address?", "email", true],
      ["What is your age?", "radio", true],
    ]);
    expect(volunteer.questions[2]?.options).toEqual(["Younger than 18", "19-30", "31-45", "46-65", "Older than 65"]);
    expect(volunteer.advance).toBeDefined();
    expect(volunteer.submit).toBeUndefined();

    // The phone field is the number; its country picker keeps its default.
    expect(filloutDriver.snapshot(fixture("fillout", "phone"), FILLOUT_URL).questions)
      .toMatchObject([{ label: "What's your contact phone number?", kind: "tel", required: false }]);
    const departments = filloutDriver.snapshot(fixture("fillout", "departments"), FILLOUT_URL);
    expect(departments.questions).toMatchObject([{ label: "Which department(s) are you interested in?", kind: "multiselect", control: "aria", currentValue: "" }]);
    expect(departments.questions[0]?.options).toHaveLength(8);

    // The last page submits with the form's own button.
    const references = filloutDriver.snapshot(fixture("fillout", "references"), FILLOUT_URL);
    expect(references.questions.map((q) => q.label)).toEqual(["Full Name", "Email", "Relationship", "Full Name", "Email", "Relationship"]);
    // The repeated labels are the references', not the applicant's: only an exact saved answer for the section fills them.
    expect(references.questions.map((q) => q.exactAnswerLabel)).toEqual([
      "Reference 1: Full Name", "Reference 1: Email", "Reference 1: Relationship",
      "Reference 2: Full Name", "Reference 2: Email", "Reference 2: Relationship",
    ]);
    expect(references.submit).toBeDefined();
    expect(references.advance).toBeUndefined();

    // A one-page job application: an address splits into its parts, the State is a react-select.
    const job = filloutDriver.snapshot(fixture("fillout", "job"), "https://forms.fillout.com/t/4Mz8DaL5aFus");
    expect(job.questions.find((q) => q.label === "What is your current address? (State / Province)")).toMatchObject({ kind: "select", control: "combobox" });
    expect(job.questions.find((q) => q.label === "Are you legally eligible to work in this country?")).toMatchObject({ kind: "radio", options: ["Yes", "No"] });
    expect(job.questions.find((q) => q.kind === "file")).toMatchObject({ label: "Please provide your cover letter and resume below", uploadState: "empty" });
    expect(job.submit).toBeDefined();
  });

  it("reads Fillout's errors and FilePond's upload states", () => {
    expect(filloutDriver.snapshot(fixture("fillout", "volunteer-errors"), FILLOUT_URL).errors).toEqual([
      "What's your name?: Field is required",
      "What is your email address?: Please enter a valid email",
      "What is your age?: Field is required",
    ]);
    const resume = (name: string) => filloutDriver.snapshot(fixture("fillout", name), FILLOUT_URL).questions[0];
    expect(resume("resume")).toMatchObject({ label: "For us to get to know you better, please upload your resume here:", kind: "file", control: "upload-widget", uploadState: "empty" });
    expect(resume("resume")?.selector).toMatch(/^\[id="filepond--browser-/);
    expect(resume("resume-uploading")?.uploadState).toBe("uploading");
    expect(resume("resume-uploaded")).toMatchObject({ uploadState: "uploaded", currentValue: "resume.pdf" });
    expect(resume("resume-failed")?.uploadState).toBe("failed");
    expect(filloutDriver.snapshot(fixture("fillout", "resume-failed"), FILLOUT_URL).errors)
      .toEqual(["For us to get to know you better, please upload your resume here:: Error during upload resume.pdf tap to retry"]);
  });

  it("reads only the focused Typeform question, without its number or key hints", () => {
    expect(typeformDriver.snapshot(fixture("typeform", "welcome"), TYPEFORM_URL)).toMatchObject({ state: "form", step: "welcome-screen", questions: [] });
    expect(typeformDriver.snapshot(fixture("typeform", "welcome"), TYPEFORM_URL).advance).toBeDefined();
    const firstName = typeformDriver.snapshot(fixture("typeform", "first-name"), TYPEFORM_URL);
    expect(firstName.questions).toMatchObject([{ id: "88fff8bc-dbb1-43e9-af8e-085ed6b374e0", label: "First things first, what's your first name?", kind: "text", required: false }]);
    expect(firstName.advance).toBeDefined();
    const storing = typeformDriver.snapshot(fixture("typeform", "storing"), TYPEFORM_URL);
    expect(storing.questions).toMatchObject([{
      label: "Would you be okay with us storing your resume to see if there's a match with future vacancies?",
      kind: "radio", control: "aria", options: ["I accept", "I don’t accept"],
    }]);
    expect(storing.submit).toBeDefined();
    expect(storing.advance).toBeUndefined();

    const resume = (name: string) => typeformDriver.snapshot(fixture("typeform", name), TYPEFORM_URL).questions[0];
    expect(resume("resume")).toMatchObject({ id: "6a59da2c-d158-4693-9082-5c961c1f8c3a", label: "Time to upload your resume, Ada Lovelace.", kind: "file", uploadState: "empty" });
    expect(resume("resume-uploading")?.uploadState).toBe("uploading");
    expect(resume("resume-uploaded")).toMatchObject({ uploadState: "uploaded", currentValue: "resume.pdf" });
    expect(resume("resume-failed")?.uploadState).toBe("failed");

    // A required question left empty: Typeform shows its error and hides OK.
    const errors = typeformDriver.snapshot(fixture("typeform", "newsletter-errors"), TYPEFORM_URL);
    expect(errors.questions).toMatchObject([{ kind: "email", required: true }]);
    expect(errors.errors).toEqual(["Please fill in Sign up for our newsletter to receive exclusive updates, invitations, and expert tips from our team."]);
    expect(errors.advance).toBeUndefined();
  });

  it("reads a Tally page's questions, native radios, upload states and errors", () => {
    const page1 = tallyDriver.snapshot(fixture("tally", "page-1"), TALLY_URL);
    expect(page1).toMatchObject({ step: "Page 1 of 5", questions: [{ label: "Hi! What's your name?", kind: "text", required: true }] });
    expect(page1.advance).toBeDefined();
    expect(tallyDriver.snapshot(fixture("tally", "page-2"), TALLY_URL).questions).toMatchObject([{
      id: "83fc6c32-ea53-43f5-ac55-537dbc42fdf7", label: "What can I help you with Ada Lovelace?",
      kind: "radio", control: "native", required: true, options: ["Graphic design", "Web design", "Web development"],
    }]);
    const resume = tallyDriver.snapshot(fixture("tally", "resume"), TALLY_URL);
    expect(resume.questions.map(({ label, kind }) => [label, kind])).toEqual([
      ["Can you share more information about your project?", "textarea"],
      ["Or any documents you'd like to share?", "file"],
      ["Is there a website I can visit?", "url"],
      ["Do you have a budget in mind?", "number"],
      ["What is your deadline?", "date"],
    ]);
    const upload = (name: string) => tallyDriver.snapshot(fixture("tally", name), TALLY_URL).questions[1];
    expect(upload("resume")?.uploadState).toBe("empty");
    expect(upload("resume-uploading")?.uploadState).toBe("uploading");
    expect(upload("resume-uploaded")).toMatchObject({ uploadState: "uploaded", currentValue: "resume.pdf" });
    expect(upload("resume-failed")?.uploadState).toBe("failed");

    const contact = tallyDriver.snapshot(fixture("tally", "contact"), TALLY_URL);
    expect(contact.questions).toMatchObject([
      { label: "How can I contact you?", kind: "email", required: true },
      { label: "Phone", kind: "tel", required: false },
    ]);
    expect(contact.submit).toBeDefined();
    expect(tallyDriver.snapshot(fixture("tally", "contact-errors"), TALLY_URL).errors).toEqual(["How can I contact you?: Please enter a value"]);
  });

  it("reads each tool's own thank-you screen, and refuses a screen it cannot place", () => {
    expect(filloutDriver.snapshot(fixture("fillout", "thanks"), FILLOUT_URL)).toMatchObject({ state: "confirmation", confirmationText: "Thank you" });
    expect(typeformDriver.snapshot(fixture("typeform", "thanks"), TYPEFORM_URL).state).toBe("confirmation");
    expect(tallyDriver.snapshot(fixture("tally", "thanks"), TALLY_URL)).toMatchObject({
      state: "confirmation", confirmationText: "Thanks for reaching out Ada Lovelace, I'll be in touch shortly!",
    });
    // The question pages carry the thank-you markup preloaded and hidden: they are not a thank-you.
    expect(filloutDriver.snapshot(fixture("fillout", "references"), FILLOUT_URL).state).toBe("form");
    expect(typeformDriver.snapshot(fixture("typeform", "storing"), TYPEFORM_URL).state).toBe("form");

    // No closed form was captured: this is the notice text the driver looks for, on a page with no questions.
    expect(tallyDriver.snapshot("<html><body><main><h1>This form is no longer accepting responses</h1></main></body></html>", TALLY_URL).state).toBe("closed");
    expect(() => tallyDriver.snapshot("<html><body><main><form><p>Loading…</p></form></main></body></html>", TALLY_URL)).toThrow(/no question/);
    // A question in a widget the driver does not know stops the run instead of being guessed at.
    expect(() => tallyDriver.snapshot(
      replaceAll(fixture("tally", "page-1"), [['<input id="d51c5ac9-46e7-4b63-94dd-1dd27234316f" type="text"', '<input id="d51c5ac9-46e7-4b63-94dd-1dd27234316f" type="color"']]),
      TALLY_URL,
    )).toThrow(/unsupported input type "color"/);
    // Only a form URL of the tool's own is read.
    expect(() => tallyDriver.snapshot(fixture("tally", "page-1"), HOST_URL)).toThrow(/not a Tally form URL/);
  });

  it("plans a click on the option itself for custom choices, and a check for native ones", () => {
    const volunteer = filloutDriver.snapshot(fixture("fillout", "volunteer"), FILLOUT_URL);
    const age = volunteer.questions[2]!;
    const [click] = filloutDriver.plan(volunteer, [{ question: age, value: "31-45", source: "answer:age" }]);
    expect(click).toMatchObject({ type: "click", questionId: age.id });
    expect(fixture("fillout", "volunteer")).toContain("31-45");
    const page2 = tallyDriver.snapshot(fixture("tally", "page-2"), TALLY_URL);
    expect(tallyDriver.plan(page2, [{ question: page2.questions[0]!, value: "Web development", source: "answer:service" }])).toEqual([
      { type: "check", questionId: "83fc6c32-ea53-43f5-ac55-537dbc42fdf7", selector: '[id="choice_d6d04ff9-d3a7-4094-baa5-6fab4db6fe59"]', checked: true },
    ]);
  });
});

describe.each(TOOLS)("$name: running an application", ({ make, final, resumeLabel, required }) => {
  registerBuiltinAtsDrivers();
  const uploadReason = (outcome: string) => (typeof resumeLabel === "string"
    ? [`the upload for "${resumeLabel}" ${outcome}`]
    : [expect.stringMatching(new RegExp(`^the upload for "${resumeLabel.source.slice(1)}.*" ${outcome}$`))]);

  it("walks every screen with the form's Next, uploads through the widget and submits once, through the submit decision", async () => {
    const tool = make("instant");
    const submit = submitOf(tool, final);
    const { result, actuator, decideSubmit, onNeedsAnswer } = replay(tool);
    expect(await result).toMatchObject({ status: "submitted", resumeUsed: "example-cv", submitAttempted: true });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(onNeedsAnswer).not.toHaveBeenCalled();
    expect(actuator.state).toBe("thanks");
    expect(actuator.visited).toContain(final);
    expect(actuator.performed).toContainEqual(expect.objectContaining({ type: "upload", fileRef: "/fixtures/ada-lovelace.pdf" }));
    expect(actuator.performed.at(-1)).toEqual({ type: "click", questionId: "", selector: submit });
    // Next and Submit can sit in the same place (Fillout, Tally): count arrivals at the thank-you instead.
    expect(actuator.visited.filter((state) => state === "thanks")).toHaveLength(1);
  });

  it("waits for a slow upload to show as uploaded before it moves on", async () => {
    const { result, actuator, sleep } = replay(make("slow"));
    expect(await result).toMatchObject({ status: "submitted", reasons: [] });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(actuator.state).toBe("thanks");
  });

  it("stops as needs-human, without submitting, when the upload never finishes", async () => {
    const tool = make("stuck");
    const { result, actuator, decideSubmit } = replay(tool);
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "needs-human", submitAttempted: false });
    expect(outcome.reasons).toEqual(uploadReason("did not finish within 5s"));
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.state).toBe("resume-uploading");
  });

  it("stops as failed when the widget reports the upload failed", async () => {
    const { result, actuator, decideSubmit } = replay(make("error"));
    const outcome = await result;
    expect(outcome.status).toBe("failed");
    expect(outcome.reasons[0]).toEqual(uploadReason("failed")[0]);
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.state).toBe("resume-failed");
  });

  it("stops with needs-answer on a required question memory lacks, and never moves past it or submits", async () => {
    const { result, actuator, decideSubmit, onNeedsAnswer } = replay(make("instant"), { saved: [], initial: required.initial });
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "needs-answer", submitAttempted: false });
    expect(outcome.reasons).toContain(`required question has no saved answer: "${required.label}"`);
    expect(onNeedsAnswer).toHaveBeenCalledWith(expect.objectContaining({ label: required.label, required: true }), expect.anything());
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.performed).toEqual([]);
    expect(actuator.state).toBe(required.initial);
  });

  it("fills but does not submit when the submit policy says no", async () => {
    const tool = make("instant");
    const { result, actuator, decideSubmit } = replay(tool, { allowed: false });
    expect(await result).toMatchObject({ status: "filled", submitAttempted: false, reasons: ["submit policy: on-approval"] });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(actuator.state).toBe(final);
    expect(actuator.visited).not.toContain("thanks");
    expect(submitOf(tool, final)).toBeDefined();
  });
});

describe("survey-form drivers: closed forms and early thanks", () => {
  registerBuiltinAtsDrivers();

  it("reports a closed form as closed and touches nothing", async () => {
    const tool = { ...tally("instant"), states: { closed: "<html><body><main><h1>This form is no longer accepting responses</h1></main></body></html>" } };
    const { result, actuator } = replay(tool, { initial: "closed" });
    expect((await result).status).toBe("closed");
    expect(actuator.performed).toEqual([]);
  });

  it("does not count a thank-you screen seen before anything was submitted", async () => {
    const { result, decideSubmit } = replay(tally("instant"), { initial: "thanks" });
    expect(await result).toMatchObject({ status: "failed", submitAttempted: false });
    expect(decideSubmit).not.toHaveBeenCalled();
  });

});
