import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator, type FixtureActuator } from "../../testing/fixture-actuator.js";
import type { FillAction, FormActuator } from "../../types.js";
import { filloutDriver, tallyDriver, typeformDriver } from "../survey-forms.js";

// Every form, employer and person here is invented (PANT-3128).
const FILLOUT_URL = "https://forms.fillout.com/t/exAmpleF1";
const TYPEFORM_URL = "https://form.typeform.com/to/exAmpleT1";
const TALLY_URL = "https://tally.so/r/exAmpleL1";
const HOST_URL = "https://jobs.example.org/fractional-data-lead";

const fixture = (tool: string, name: string) => readFileSync(new URL(`../__fixtures__/${tool}/${name}.html`, import.meta.url), "utf8");
const replaceAll = (html: string, pairs: [string, string][]) => pairs.reduce((out, [from, to]) => {
  if (!out.includes(from)) throw new Error(`fixture has no ${from}`);
  return out.replace(from, to);
}, html);
/** The upload widget as it looks in one state: that part shown, the others still hidden. */
const showUpload = (html: string, marker: string) => replaceAll(html, [[`${marker} hidden`, marker]]);

const PROFILE = {
  firstName: "Avery",
  lastName: "Example",
  fullName: "Avery Example",
  email: "avery@example.org",
  linkedin: "https://www.linkedin.com/in/avery-example",
};
const SAVED = [{ topic: "authorized", question: "Are you legally authorized to work in the United States?", answer: "Yes" }];
const AUTHORIZED = "Are you legally authorized to work in the United States?";

type UploadMode = "instant" | "slow" | "stuck" | "error";

interface Tool {
  url: string;
  /** How the upload widget behaves after a file is put in. */
  mode: UploadMode;
  states: Record<string, string>;
  initial: string;
  /** The state a performed action leads to. */
  next(state: string, action: FillAction): string | undefined;
}

function fillout(upload: UploadMode): Tool {
  const contact = fixture("fillout", "contact");
  const eligibility = fixture("fillout", "eligibility");
  const documents = fixture("fillout", "documents");
  const states: Record<string, string> = {
    contact,
    "contact-filled": replaceAll(contact, [
      ['id="fo-full-name" type="text" required value=""', 'id="fo-full-name" type="text" required value="Avery Example"'],
      ['id="fo-email" type="email" required value=""', 'id="fo-email" type="email" required value="avery@example.org"'],
    ]),
    eligibility,
    "eligibility-filled": replaceAll(eligibility, [['role="radio" aria-checked="false"', 'role="radio" aria-checked="true"']]),
    documents,
    "documents-uploading": showUpload(documents, 'data-upload-status="uploading"'),
    "documents-uploaded": showUpload(documents, 'data-upload-status="uploaded"'),
    "documents-error": showUpload(documents, 'data-upload-status="error"'),
    thanks: fixture("fillout", "thanks"),
    closed: fixture("fillout", "closed"),
  };
  return {
    url: FILLOUT_URL,
    mode: upload,
    states,
    initial: "contact",
    next(state, action) {
      if (action.selector === '[id="fo-next"]') return { "contact-filled": "eligibility", "eligibility-filled": "documents" }[state];
      if (action.selector === '[id="fo-submit"]') return "thanks";
      if (action.type === "upload") return uploadTarget(upload, "documents");
      return states[`${state}-filled`] !== undefined ? `${state}-filled` : undefined;
    },
  };
}

function typeform(upload: UploadMode): Tool {
  const firstName = fixture("typeform", "first-name");
  const authorized = fixture("typeform", "authorized");
  const documents = fixture("typeform", "documents");
  const states: Record<string, string> = {
    welcome: fixture("typeform", "welcome"),
    "first-name": firstName,
    "first-name-filled": replaceAll(firstName, [['required value=""', 'required value="Avery"']]),
    authorized,
    "authorized-filled": replaceAll(authorized, [['role="radio" aria-checked="false"', 'role="radio" aria-checked="true"']]),
    documents,
    "documents-uploading": showUpload(documents, 'data-qa="file-upload-progress"'),
    "documents-uploaded": showUpload(documents, 'data-qa="uploaded-file-name"'),
    "documents-error": showUpload(documents, 'data-qa="file-upload-error"'),
    thanks: fixture("typeform", "thanks"),
  };
  const NEXT: Record<string, Record<string, string>> = {
    '[id="tf-start"]': { welcome: "first-name" },
    '[id="tf-ok-first-name"]': { "first-name-filled": "authorized" },
    '[id="tf-ok-authorized"]': { "authorized-filled": "documents" },
  };
  return {
    url: TYPEFORM_URL,
    mode: upload,
    states,
    initial: "welcome",
    next(state, action) {
      const step = NEXT[action.selector];
      if (step) return step[state];
      if (action.selector === '[id="tf-submit"]') return "thanks";
      if (action.type === "upload") return uploadTarget(upload, "documents");
      return states[`${state}-filled`] !== undefined ? `${state}-filled` : undefined;
    },
  };
}

function tally(upload: UploadMode): Tool {
  const page1 = fixture("tally", "page-1");
  const page2 = fixture("tally", "page-2");
  const checked = replaceAll(page2, [['id="tl-auth-yes" type="radio"', 'id="tl-auth-yes" type="radio" checked']]);
  const states: Record<string, string> = {
    "page-1": page1,
    "page-1-filled": replaceAll(page1, [
      ['id="tl-full-name" type="text" required value=""', 'id="tl-full-name" type="text" required value="Avery Example"'],
      ['id="tl-email" type="email" required value=""', 'id="tl-email" type="email" required value="avery@example.org"'],
      ['id="tl-linkedin" type="url" value=""', 'id="tl-linkedin" type="url" value="https://www.linkedin.com/in/avery-example"'],
    ]),
    "page-2": page2,
    "page-2-filled": checked,
    "page-2-filled-uploading": showUpload(checked, 'data-tally-upload="uploading"'),
    "page-2-filled-uploaded": showUpload(checked, 'data-tally-upload="uploaded"'),
    "page-2-filled-error": showUpload(checked, 'data-tally-upload="error"'),
    thanks: fixture("tally", "thanks"),
    closed: fixture("tally", "closed"),
  };
  return {
    url: TALLY_URL,
    mode: upload,
    states,
    initial: "page-1",
    next(state, action) {
      if (action.selector === '[id="tl-next"]') return state === "page-1-filled" ? "page-2" : undefined;
      if (action.selector === '[id="tl-submit"]') return "thanks";
      if (action.type === "upload") return uploadTarget(upload, state);
      return states[`${state}-filled`] !== undefined ? `${state}-filled` : undefined;
    },
  };
}

function uploadTarget(mode: UploadMode, state: string): string {
  return `${state}-${mode === "instant" ? "uploaded" : mode === "error" ? "error" : "uploading"}`;
}

/**
 * The fixture actuator, except that a "slow" upload finishes after the
 * engine has waited twice: the uploading state then reads as uploaded.
 */
function withUploadClock(actuator: FixtureActuator, states: Record<string, string>, mode: UploadMode, waits: { count: number }): FormActuator {
  return {
    ...actuator,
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
  const actuator = createFixtureActuator({
    states: tool.states,
    initial,
    checkSelectors: true,
    transition: (state, action) => tool.next(state, action),
  });
  const waits = { count: 0 };
  const sleep = vi.fn(async () => { waits.count += 1; });
  const decideSubmit = vi.fn(() => ({ allowed, reasons: allowed ? [] : ["submit policy: on-approval"] }));
  const onNeedsAnswer = vi.fn();
  const result = runApplyItem({
    gigKey: "example-board:data-lead",
    url: tool.url,
    resume: { id: "example-cv", fileRef: "/fixtures/avery-example.pdf" },
  }, {
    resolveDriver: resolveAtsDriver,
    actuator: withUploadClock(actuator, tool.states, tool.mode, waits),
    knowledge: { profile: PROFILE, recall: () => saved },
    decideSubmit,
    onNeedsAnswer,
    settle: { attempts: 1, sleep },
    uploadWait: { timeoutMs: 5000, delayMs: 1000 },
  });
  return { result, actuator, decideSubmit, onNeedsAnswer, sleep };
}

const TOOLS = [
  { name: "Fillout", make: fillout, final: "documents", submit: '[id="fo-submit"]', resumeLabel: "Resume" },
  { name: "Typeform", make: typeform, final: "documents", submit: '[id="tf-submit"]', resumeLabel: "Please upload your resume" },
  { name: "Tally", make: tally, final: "page-2-filled", submit: '[id="tl-submit"]', resumeLabel: "Resume" },
] as const;

const SKIPS = ['[id="fo-skip"]', '[id="tf-skip"]'];

describe("survey-form drivers: routing", () => {
  registerBuiltinAtsDrivers();

  it("routes each tool's form URLs to its driver, and nothing else", () => {
    expect(resolveAtsDriver(FILLOUT_URL)?.id).toBe("fillout");
    expect(resolveAtsDriver("https://exampleco.fillout.com/t/exAmpleF1")?.id).toBe("fillout");
    expect(resolveAtsDriver(TYPEFORM_URL)?.id).toBe("typeform");
    expect(resolveAtsDriver("https://exampleco.typeform.com/to/exAmpleT1")?.id).toBe("typeform");
    expect(resolveAtsDriver(TALLY_URL)?.id).toBe("tally");
    expect(resolveAtsDriver("https://tally.so/embed/exAmpleL1?alignLeft=1")?.id).toBe("tally");
    for (const url of [
      "http://tally.so/r/exAmpleL1",
      "https://tally.so/pricing",
      "https://tally.so.example.org/r/exAmpleL1",
      "https://www.typeform.com/pricing/",
      "https://fillout.com.example.org/t/exAmpleF1",
      "https://www.fillout.com/blog",
    ]) expect(resolveAtsDriver(url), url).toBeUndefined();
  });

  it("finds the one form a job page embeds, from the embed snippet", () => {
    expect(filloutDriver.matches(HOST_URL, fixture("fillout", "embed-host"))).toBe(true);
    expect(filloutDriver.embeddedFormUrl?.(fixture("fillout", "embed-host"), HOST_URL)).toBe(FILLOUT_URL);
    expect(typeformDriver.embeddedFormUrl?.(fixture("typeform", "embed-host"), HOST_URL)).toBe(TYPEFORM_URL);
    expect(tallyDriver.embeddedFormUrl?.(fixture("tally", "embed-host"), HOST_URL)).toBe("https://tally.so/embed/exAmpleL1?alignLeft=1&hideTitle=1");
    // A page with no form of the tool's, or one already on the form, is not an embed.
    expect(tallyDriver.matches(HOST_URL, fixture("fillout", "embed-host"))).toBe(false);
    expect(filloutDriver.embeddedFormUrl?.(fixture("fillout", "contact"), FILLOUT_URL)).toBeUndefined();
    // An embed id that is not a form id, or a URL that is not https, is refused.
    expect(filloutDriver.embeddedFormUrl?.('<div data-fillout-id="../../evil"></div>', HOST_URL)).toBeUndefined();
    expect(tallyDriver.embeddedFormUrl?.('<iframe data-tally-src="http://tally.so/embed/x1"></iframe>', HOST_URL)).toBeUndefined();
    // Two different forms on one page: which one is the application is not known.
    expect(typeformDriver.embeddedFormUrl?.('<div data-tf-live="formA1"></div><div data-tf-live="formB2"></div>', HOST_URL)).toBeUndefined();
  });
});

describe("survey-form drivers: reading a screen", () => {
  it("reads Fillout questions verbatim, with custom choices and the upload widget's state", () => {
    const contact = filloutDriver.snapshot(fixture("fillout", "contact"), FILLOUT_URL);
    expect(contact.questions.map(({ label, kind, required }) => [label, kind, required])).toEqual([
      ["Full name", "text", true],
      ["Email", "email", true],
    ]);
    expect(contact.advance).toEqual({ selector: '[id="fo-next"]' });

    const eligibility = filloutDriver.snapshot(fixture("fillout", "eligibility"), FILLOUT_URL);
    expect(eligibility.questions).toMatchObject([{ id: "authorized", label: AUTHORIZED, kind: "radio", required: true, options: ["Yes", "No"], currentValue: "" }]);
    // The real Next, never Skip or Back.
    expect(eligibility.advance).toEqual({ selector: '[id="fo-next"]' });

    const documents = filloutDriver.snapshot(fixture("fillout", "documents"), FILLOUT_URL);
    expect(documents.questions).toMatchObject([
      { id: "resume", label: "Resume", kind: "file", required: true, uploadState: "empty", selector: '[id="fo-resume"]' },
      { id: "newsletter", label: "Send me product updates and our newsletter", kind: "consent", required: false, currentValue: "unchecked" },
    ]);
    expect(documents.submit).toEqual({ selector: '[id="fo-submit"]' });
    expect(documents.advance).toBeUndefined();
    const uploading = filloutDriver.snapshot(showUpload(fixture("fillout", "documents"), 'data-upload-status="uploading"'), FILLOUT_URL);
    expect(uploading.questions[0]?.uploadState).toBe("uploading");
    const uploaded = filloutDriver.snapshot(showUpload(fixture("fillout", "documents"), 'data-upload-status="uploaded"'), FILLOUT_URL);
    expect(uploaded.questions[0]).toMatchObject({ uploadState: "uploaded", currentValue: "avery-example.pdf" });
    const failed = filloutDriver.snapshot(showUpload(fixture("fillout", "documents"), 'data-upload-status="error"'), FILLOUT_URL);
    expect(failed.questions[0]?.uploadState).toBe("failed");
    expect(failed.errors).toEqual(["Resume: Upload failed. Please try again."]);
  });

  it("reads only the focused Typeform question, without its number or key hints", () => {
    expect(typeformDriver.snapshot(fixture("typeform", "welcome"), TYPEFORM_URL)).toMatchObject({
      state: "form", step: "welcome", questions: [], advance: { selector: '[id="tf-start"]' },
    });
    const firstName = typeformDriver.snapshot(fixture("typeform", "first-name"), TYPEFORM_URL);
    expect(firstName.questions).toMatchObject([{ id: "first-name", label: "First name", kind: "text", required: true }]);
    expect(firstName.advance).toEqual({ selector: '[id="tf-ok-first-name"]' });
    const authorized = typeformDriver.snapshot(fixture("typeform", "authorized"), TYPEFORM_URL);
    expect(authorized.questions).toMatchObject([{ id: "authorized", label: AUTHORIZED, kind: "radio", required: true, options: ["Yes", "No"] }]);
    expect(authorized.advance).toEqual({ selector: '[id="tf-ok-authorized"]' });
    const documents = typeformDriver.snapshot(fixture("typeform", "documents"), TYPEFORM_URL);
    expect(documents.questions).toMatchObject([{ id: "resume", label: "Please upload your resume", kind: "file", required: true, uploadState: "empty" }]);
    expect(documents.submit).toEqual({ selector: '[id="tf-submit"]' });
  });

  it("reads a Tally page's questions, native radios and limits", () => {
    const page1 = tallyDriver.snapshot(fixture("tally", "page-1"), TALLY_URL);
    expect(page1.questions.map(({ label, kind, required }) => [label, kind, required])).toEqual([
      ["Full name", "text", true],
      ["Email", "email", true],
      ["LinkedIn profile", "url", false],
    ]);
    expect(page1.questions[0]?.format).toEqual({ maxLength: 120 });
    expect(page1.advance).toEqual({ selector: '[id="tl-next"]' });
    const page2 = tallyDriver.snapshot(fixture("tally", "page-2"), TALLY_URL);
    expect(page2.questions).toMatchObject([
      { id: "authorized", label: AUTHORIZED, kind: "radio", control: "native", required: true, options: ["Yes", "No"] },
      { id: "resume", label: "Resume", kind: "file", required: true, uploadState: "empty" },
    ]);
    expect(page2.submit).toEqual({ selector: '[id="tl-submit"]' });
  });

  it("reads thank-you and closed screens, and refuses a screen it cannot place", () => {
    expect(filloutDriver.snapshot(fixture("fillout", "thanks"), FILLOUT_URL)).toMatchObject({
      state: "confirmation", confirmationText: "Thank you! Your application has been submitted. We will be in touch.",
    });
    expect(typeformDriver.snapshot(fixture("typeform", "thanks"), TYPEFORM_URL).state).toBe("confirmation");
    expect(tallyDriver.snapshot(fixture("tally", "thanks"), TALLY_URL).state).toBe("confirmation");
    expect(filloutDriver.snapshot(fixture("fillout", "closed"), FILLOUT_URL).state).toBe("closed");
    expect(tallyDriver.snapshot(fixture("tally", "closed"), TALLY_URL).state).toBe("closed");
    expect(() => tallyDriver.snapshot("<html><body><p>Loading…</p></body></html>", TALLY_URL)).toThrow(/no question/);
    // A question in a widget the driver does not know stops the run instead of being guessed at.
    expect(() => tallyDriver.snapshot(
      '<div data-tally-block="sig"><h3 data-tally-title>Signature *</h3><canvas></canvas></div><button>Submit</button>',
      TALLY_URL,
    )).toThrow(/unsupported widget/);
    // Only a form URL of the tool's own is read.
    expect(() => tallyDriver.snapshot(fixture("tally", "page-1"), HOST_URL)).toThrow(/not a Tally form URL/);
  });

  it("plans a click on the option itself for custom choices, and a check for native ones", () => {
    const eligibility = filloutDriver.snapshot(fixture("fillout", "eligibility"), FILLOUT_URL);
    const [question] = eligibility.questions;
    const actions = filloutDriver.plan(eligibility, [{ question: question!, value: "Yes", source: "answer-memory" }]);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ type: "click", questionId: "authorized" });
    expect(actions[0]?.selector).toMatch(/nth-child\(1\)$/);
    const page2 = tallyDriver.snapshot(fixture("tally", "page-2"), TALLY_URL);
    expect(tallyDriver.plan(page2, [{ question: page2.questions[0]!, value: "Yes", source: "answer-memory" }])).toEqual([
      { type: "check", questionId: "authorized", selector: '[id="tl-auth-yes"]', checked: true },
    ]);
  });
});

describe.each(TOOLS)("$name: running an application", ({ make, final, submit, resumeLabel }) => {
  registerBuiltinAtsDrivers();

  it("walks every screen with the form's Next, uploads through the widget and submits once, through the submit decision", async () => {
    const tool = make("instant");
    const { result, actuator, decideSubmit, onNeedsAnswer } = replay(tool);
    expect(await result).toMatchObject({ status: "submitted", resumeUsed: "example-cv", submitAttempted: true });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(onNeedsAnswer).not.toHaveBeenCalled();
    expect(actuator.state).toBe("thanks");
    expect(actuator.performed).toContainEqual(expect.objectContaining({ type: "upload", questionId: "resume", fileRef: "/fixtures/avery-example.pdf" }));
    expect(actuator.performed.at(-1)).toEqual({ type: "click", questionId: "", selector: submit });
    expect(actuator.performed.filter((a) => a.selector === submit)).toHaveLength(1);
    for (const action of actuator.performed) expect(SKIPS).not.toContain(action.selector);
  });

  it("waits for a slow upload to show as uploaded before it submits", async () => {
    const { result, actuator, sleep } = replay(make("slow"));
    expect(await result).toMatchObject({ status: "submitted", reasons: [] });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(actuator.performed.at(-1)?.selector).toBe(submit);
  });

  it("stops as needs-human, without submitting, when the upload never finishes", async () => {
    const { result, actuator, decideSubmit } = replay(make("stuck"));
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "needs-human", submitAttempted: false });
    expect(outcome.reasons).toEqual([`the upload for "${resumeLabel}" did not finish within 5s`]);
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.performed.some((a) => a.selector === submit)).toBe(false);
  });

  it("stops as failed when the widget reports the upload failed", async () => {
    const { result, actuator } = replay(make("error"));
    const outcome = await result;
    expect(outcome.status).toBe("failed");
    expect(outcome.reasons[0]).toBe(`the upload for "${resumeLabel}" failed`);
    expect(actuator.performed.some((a) => a.selector === submit)).toBe(false);
  });

  it("stops with needs-answer on a required question memory lacks, and never skips past it or submits", async () => {
    const { result, actuator, decideSubmit, onNeedsAnswer } = replay(make("instant"), { saved: [] });
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "needs-answer", submitAttempted: false });
    expect(outcome.reasons).toEqual([`required question has no saved answer: "${AUTHORIZED}"`]);
    expect(onNeedsAnswer).toHaveBeenCalledWith(expect.objectContaining({ label: AUTHORIZED, required: true }), expect.anything());
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.performed.some((a) => a.questionId === "authorized")).toBe(false);
    for (const action of actuator.performed) {
      expect(SKIPS).not.toContain(action.selector);
      expect(action.selector).not.toBe(submit);
    }
  });

  it("fills but does not submit when the submit policy says no", async () => {
    const { result, actuator, decideSubmit } = replay(make("instant"), { allowed: false });
    expect(await result).toMatchObject({ status: "filled", submitAttempted: false, reasons: ["submit policy: on-approval"] });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(actuator.state).toBe(`${final}-uploaded`);
    expect(actuator.performed.some((a) => a.selector === submit)).toBe(false);
  });
});

describe("survey-form drivers: closed forms and early thanks", () => {
  registerBuiltinAtsDrivers();

  it("reports a closed form as closed and touches nothing", async () => {
    const { result, actuator } = replay(fillout("instant"), { initial: "closed" });
    expect((await result).status).toBe("closed");
    expect(actuator.performed).toEqual([]);
  });

  it("does not count a thank-you screen seen before anything was submitted", async () => {
    const { result, decideSubmit } = replay(tally("instant"), { initial: "thanks" });
    expect(await result).toMatchObject({ status: "failed", submitAttempted: false });
    expect(decideSubmit).not.toHaveBeenCalled();
  });
});
