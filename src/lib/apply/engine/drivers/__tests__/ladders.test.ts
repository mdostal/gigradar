import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";
import type { FillAction } from "../../types.js";
import { laddersDriver } from "../ladders.js";

// Every page, employer and person here is invented (PANT-1960).
const URL_POSTING = "https://www.theladders.com/job/director-data-platform-example-lighthouse_81234567";
const fixture = (name: string) => readFileSync(new URL(`../__fixtures__/ladders/${name}.html`, import.meta.url), "utf8");
const replaceAll = (html: string, pairs: [string, string][]) => pairs.reduce((out, [from, to]) => {
  if (!out.includes(from)) throw new Error(`fixture has no ${from}`);
  return out.replace(from, to);
}, html);

const pages = {
  posting: fixture("posting"),
  resume: fixture("resume"),
  contact: fixture("contact"),
  employment: fixture("employment"),
  eligibility: fixture("eligibility"),
  "self-id": fixture("self-id"),
  review: fixture("review"),
  confirmation: fixture("confirmation"),
  closed: fixture("closed"),
  upsell: fixture("upsell"),
};
const filled: Record<string, string> = {
  "resume-filled": pages.resume,
  "contact-filled": replaceAll(pages.contact, [
    ['id="first-name"', 'id="first-name" value="Avery"'],
    ['id="last-name"', 'id="last-name" value="Example"'],
    ['id="email"', 'id="email" value="avery@example.org"'],
    ['id="phone"', 'id="phone" value="555-0100"'],
  ]),
  "employment-filled": replaceAll(pages.employment, [
    ['id="employer"', 'id="employer" value="Example Harbor Analytics"'],
    ['id="job-title"', 'id="job-title" value="Head of Data Engineering"'],
  ]),
  "eligibility-filled": replaceAll(pages.eligibility, [
    ['id="authorized-yes"', 'id="authorized-yes" checked'],
    ['id="sponsorship-no"', 'id="sponsorship-no" checked'],
  ]),
  "self-id-filled": pages["self-id"]
    .replaceAll('<option value="" selected>', '<option value="">')
    .replaceAll('value="decline-to-self-identify">', 'value="decline-to-self-identify" selected>'),
};
const NEXT_STATE: Record<string, string> = {
  posting: "resume",
  "resume-filled": "contact",
  "contact-filled": "employment",
  "employment-filled": "eligibility",
  "eligibility-filled": "self-id",
  "self-id-filled": "review",
  review: "confirmation",
};
const UPSELL_SELECTORS = ["boost", "resume-upsell", "feature-me", "upgrade", "buy"].map((id) => `[id="${id}"]`);

const SAVED = [
  { topic: "employer", question: "Current or most recent employer", answer: "Example Harbor Analytics" },
  { topic: "title", question: "Current or most recent job title", answer: "Head of Data Engineering" },
  { topic: "authorized", question: "Are you legally authorized to work in the United States?", answer: "Yes" },
  { topic: "sponsorship", question: "Will you now or in the future require visa sponsorship?", answer: "No" },
  { topic: "gender", question: "Gender", answer: "Decline to self-identify" },
  { topic: "veteran", question: "Veteran status", answer: "Decline to self-identify" },
  { topic: "disability", question: "Disability status", answer: "Decline to self-identify" },
];

function replay({ saved = SAVED, initial = "posting", resume = "/fixtures/avery-example.docx" } = {}) {
  const actuator = createFixtureActuator({
    states: { ...pages, ...filled },
    initial,
    checkSelectors: true,
    transition(state, action: FillAction) {
      if (action.type === "click" && !action.questionId) return NEXT_STATE[state];
      return filled[`${state}-filled`] !== undefined ? `${state}-filled` : undefined;
    },
  });
  const decideSubmit = vi.fn(() => ({ allowed: true, reasons: [] }));
  const onNeedsAnswer = vi.fn();
  const result = runApplyItem({
    gigKey: "ladders:81234567",
    url: URL_POSTING,
    resume: { id: "example-cv", fileRef: resume },
  }, {
    resolveDriver: resolveAtsDriver,
    actuator,
    knowledge: {
      profile: { firstName: "Avery", lastName: "Example", email: "avery@example.org", phone: "555-0100" },
      recall: () => saved,
    },
    decideSubmit,
    onNeedsAnswer,
    settle: { attempts: 1 },
  });
  return { result, actuator, decideSubmit, onNeedsAnswer };
}

describe("Ladders apply driver", () => {
  registerBuiltinAtsDrivers();

  it("routes Ladders job and apply URLs to the built-in driver, and nothing else", () => {
    expect(resolveAtsDriver(URL_POSTING)?.id).toBe("ladders");
    expect(resolveAtsDriver(`${URL_POSTING}/apply`)?.id).toBe("ladders");
    expect(resolveAtsDriver("https://www.theladders.com/premium/checkout")).toBeUndefined();
    expect(resolveAtsDriver("https://www.theladders.com.example.org/job/x_81234567")).toBeUndefined();
    expect(resolveAtsDriver("http://www.theladders.com/job/x_81234567")).toBeUndefined();
  });

  it("reads the posting's Apply button, never the upsell's", () => {
    const snap = laddersDriver.snapshot(pages.posting, URL_POSTING);
    expect(snap).toMatchObject({ state: "form", step: "posting", advance: { selector: '[id="apply-now"]' } });
  });

  it("reads each step's questions verbatim and chooses the real Next and Submit controls", () => {
    const resume = laddersDriver.snapshot(pages.resume, URL_POSTING);
    expect(resume.questions.map(({ label, kind, required }) => [label, kind, required])).toEqual([
      ["Resume", "file", true],
      ["Send me special offers and career services from our partners", "consent", false],
    ]);
    expect(resume.advance).toEqual({ selector: '[id="next"]' });
    const selfId = laddersDriver.snapshot(pages["self-id"], URL_POSTING);
    expect(selfId.questions.map((q) => [q.label, q.kind])).toEqual([
      ["Gender", "select"], ["Veteran status", "select"], ["Disability status", "select"],
    ]);
    expect(selfId.questions[2]?.options).toContain("Decline to self-identify");
    const review = laddersDriver.snapshot(pages.review, URL_POSTING);
    expect(review).toMatchObject({ submit: { selector: '[id="submit-application"]' } });
    expect(review.advance).toBeUndefined();
  });

  it("fills every step from memory and submits once, through the submit decision, never touching an upsell", async () => {
    const { result, actuator, decideSubmit, onNeedsAnswer } = replay();
    expect(await result).toMatchObject({
      status: "submitted",
      confirmation: "Your application has been submitted",
      resumeUsed: "example-cv",
      submitAttempted: true,
    });
    expect(decideSubmit).toHaveBeenCalledOnce();
    expect(onNeedsAnswer).not.toHaveBeenCalled();
    expect(actuator.visited).toEqual([
      "posting", "resume", "resume-filled", "contact", "contact-filled", "employment", "employment-filled",
      "eligibility", "eligibility-filled", "self-id", "self-id-filled", "review", "confirmation",
    ]);
    expect(actuator.performed).toContainEqual(expect.objectContaining({ type: "upload", questionId: "resume" }));
    expect(actuator.performed).toContainEqual(expect.objectContaining({ questionId: "authorized", optionText: "Yes" }));
    expect(actuator.performed).toContainEqual(expect.objectContaining({ questionId: "sponsorship", optionText: "No" }));
    // The marketing opt-in is declined: left unticked, never ticked.
    expect(actuator.performed.filter((a) => a.questionId === "partner-offers")).toEqual([
      { type: "check", questionId: "partner-offers", selector: '[id="partner-offers"]', checked: false },
    ]);
    for (const action of actuator.performed) expect(UPSELL_SELECTORS).not.toContain(action.selector);
    expect(actuator.performed.at(-1)).toEqual({ type: "click", questionId: "", selector: '[id="submit-application"]' });
  });

  it("stops with needs-answer on a self-identification question memory lacks, and never submits", async () => {
    const { result, actuator, decideSubmit, onNeedsAnswer } = replay({ saved: SAVED.filter((s) => s.topic !== "disability") });
    expect(await result).toMatchObject({ status: "needs-answer", submitAttempted: false });
    expect(onNeedsAnswer).toHaveBeenCalledWith(expect.objectContaining({ label: "Disability status", required: true }), expect.anything());
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.state).toBe("self-id");
    expect(actuator.performed.some((a) => a.questionId === "gender")).toBe(false);
  });

  it("refuses a resume that is not .docx before uploading anything", async () => {
    const { result, actuator, decideSubmit } = replay({ resume: "/fixtures/avery-example.pdf" });
    const outcome = await result;
    expect(outcome.status).toBe("failed");
    expect(outcome.reasons.join(" ")).toMatch(/\.docx/);
    expect(actuator.performed.some((a) => a.type === "upload")).toBe(false);
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("reads a closed posting as closed", async () => {
    expect(laddersDriver.snapshot(pages.closed, URL_POSTING).state).toBe("closed");
    const { result, actuator } = replay({ initial: "closed" });
    expect((await result).status).not.toBe("submitted");
    expect(actuator.performed).toEqual([]);
  });

  it("reads the confirmation despite the upsell on it, and never treats an offer page as a step", async () => {
    expect(laddersDriver.snapshot(pages.confirmation, URL_POSTING)).toMatchObject({
      state: "confirmation", confirmationText: "Your application has been submitted",
    });
    expect(() => laddersDriver.snapshot(pages.upsell, URL_POSTING)).toThrow(/paid-services offer/);
    const { result, actuator, decideSubmit } = replay({ initial: "upsell" });
    expect((await result).status).toBe("failed");
    expect(actuator.performed).toEqual([]);
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("blocks submission when the review step omits the resume filename", () => {
    const withoutResume = pages.review.replace(/<span[^>]*class="resume-file"[^>]*>.*?<\/span>/, "");
    const form = laddersDriver.snapshot(withoutResume, URL_POSTING);
    expect(laddersDriver.reviewErrors?.(form, { id: "example-cv", fileRef: "/fixtures/avery-example.docx" })).toEqual(
      expect.arrayContaining([expect.stringMatching(/does not show exactly the chosen resume/i)]),
    );
  });
});
