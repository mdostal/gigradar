import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { registerBuiltinAtsDrivers } from "../../register-builtin.js";
import { resolveAtsDriver } from "../../registry.js";
import { runApplyItem } from "../../run.js";
import { createFixtureActuator } from "../../testing/fixture-actuator.js";
import { eightfoldDriver } from "../eightfold.js";

const URL_POSTING = "https://exampleobservatory.eightfold.ai/careers/job/563";
const URL_EMPLOYER = "https://careers.example.org/careers/job/563";
const fixture = (name: string) => readFileSync(new URL(`../__fixtures__/eightfold/${name}.html`, import.meta.url), "utf8");
const form = fixture("application");
const acknowledgement = fixture("acknowledgement");
const withoutDialog = (html: string) => html.replace(/<div role="dialog"[\s\S]*?<\/div>\n/, "");
/** The upload held: the dialog never rendered (a hidden tab), and the old file still shows. */
const held = withoutDialog(acknowledgement);
/** The dialog accepted: the chosen resume replaced the prefilled one. */
const replaced = withoutDialog(acknowledgement)
  .replace("avery-old-resume.pdf", "avery-example.pdf")
  .replace('<span class="resume-pending">Upload pending</span>', "");

function replay({ afterUpload = "acknowledgement", afterAccept = "replaced", outcome = "confirmation", handOff }: {
  afterUpload?: string; afterAccept?: string; outcome?: string; handOff?: () => boolean;
} = {}) {
  const actuator = createFixtureActuator({
    states: {
      posting: fixture("posting"),
      form,
      acknowledgement,
      otherNotice: fixture("other-notice"),
      held,
      replaced,
      confirmation: fixture("confirmation"),
    },
    initial: "posting",
    checkSelectors: true,
    transition(_state, action) {
      if (action.type === "click" && action.selector === '[id="apply-button"]') return "form";
      if (action.type === "upload") return afterUpload;
      if (action.type === "click" && action.selector === '[id="privacy-accept"]') return afterAccept;
      if (action.type === "click" && action.selector === '[id="submit-application"]') return outcome;
      return undefined;
    },
  });
  const saved = [{ topic: "auth", question: "Are you legally authorized to work in the United States?", answer: "Yes" }];
  const decideSubmit = vi.fn(() => ({ allowed: true, reasons: [] }));
  const onConsent = vi.fn();
  const handOffSpy = vi.fn(handOff ?? (() => false));
  const result = runApplyItem({
    gigKey: "eightfold:exampleobservatory:563",
    url: URL_POSTING,
    resume: { id: "example-cv", fileRef: "/fixtures/avery-example.pdf" },
  }, {
    resolveDriver: resolveAtsDriver,
    actuator,
    knowledge: { profile: { firstName: "Avery", email: "avery@example.org" }, recall: () => saved },
    decideSubmit,
    onConsent,
    handOff: handOffSpy,
    settle: { attempts: 2, sleep: async () => undefined },
  });
  return { result, actuator, decideSubmit, onConsent, handOff: handOffSpy };
}

describe("Eightfold careers driver", () => {
  registerBuiltinAtsDrivers();

  it("recognises tenant careers pages, and employer-domain pages by Eightfold's app", () => {
    expect(resolveAtsDriver(URL_POSTING)?.id).toBe("eightfold");
    expect(resolveAtsDriver("https://exampleobservatory.eightfold.ai/careers?pid=563&domain=example.org")?.id).toBe("eightfold");
    expect(resolveAtsDriver(URL_EMPLOYER, fixture("posting"))?.id).toBe("eightfold");
    expect(eightfoldDriver.matches(URL_EMPLOYER)).toBe(false);
    expect(eightfoldDriver.matches(URL_EMPLOYER, "<html><body><form></form></body></html>")).toBe(false);
    expect(eightfoldDriver.matches("https://exampleobservatory.eightfold.ai/about")).toBe(false);
    expect(eightfoldDriver.matches("https://eightfold.ai.example.org/careers/job/563")).toBe(false);
    // Recognition is matches()'s job: a page read without its scripts (a trimmed T3 preview) still snapshots.
    expect(eightfoldDriver.snapshot(form.replace(/<script[^>]*><\/script>/g, ""), URL_EMPLOYER).step).toBe("application");
  });

  it("reads the posting as a step behind its Apply button", () => {
    expect(eightfoldDriver.snapshot(fixture("posting"), URL_POSTING)).toMatchObject({
      state: "form", step: "posting", questions: [], advance: { selector: '[id="apply-button"]' },
    });
  });

  it("reads the prefilled resume by the file name the page shows", () => {
    const snap = eightfoldDriver.snapshot(form, URL_POSTING);
    expect(snap).toMatchObject({ state: "form", step: "application", submit: { selector: '[id="submit-application"]' } });
    expect(snap.acknowledgement).toBeUndefined();
    expect(snap.questions.map((q) => q.label)).toEqual([
      "Resume", "First name", "Email", "Are you legally authorized to work in the United States?",
    ]);
    expect(snap.questions[0]).toMatchObject({
      id: "resume", kind: "file", required: true, control: "native", selector: '[id="resume-upload"]', shownFile: "avery-old-resume.pdf",
    });
  });

  it("offers the standard candidate-privacy notice as an acknowledgement, with its exact text", () => {
    const snap = eightfoldDriver.snapshot(acknowledgement, URL_POSTING);
    expect(snap.state).toBe("form");
    expect(snap.acknowledgement).toEqual({
      selector: '[id="privacy-accept"]',
      text: "Candidate Privacy Notice Example Observatory uses Eightfold AI to process the information you provide, including your resume, "
        + "to evaluate your application and to match you with suitable roles. Your information is handled as described in our Candidate "
        + "Privacy Notice. By selecting Accept, you acknowledge that you have read this notice.",
    });
  });

  it("treats any other dialog as a person's to read", () => {
    expect(eightfoldDriver.snapshot(fixture("other-notice"), URL_POSTING)).toMatchObject({
      state: "human-verification",
      humanVerification: { kind: "other", detail: 'Eightfold dialog is not the standard candidate-privacy notice: "Candidate Privacy Notice"' },
    });
    // The standard wording with two accept buttons is not the known dialog either.
    const twoButtons = acknowledgement.replace('<button type="button" id="privacy-accept">Accept</button>',
      '<button type="button" id="privacy-accept">Accept</button><button type="button" id="privacy-accept-all">I accept</button>');
    expect(eightfoldDriver.snapshot(twoButtons, URL_POSTING).state).toBe("human-verification");
  });

  it("accepts the standard notice, confirms the chosen resume replaced the old one, and submits", async () => {
    const { result, actuator, decideSubmit, onConsent } = replay();
    const outcome = await result;
    expect(outcome).toMatchObject({
      status: "submitted", driverId: "eightfold", confirmation: "Thank you for applying!", resumeUsed: "example-cv", submitAttempted: true,
    });
    const notice = eightfoldDriver.snapshot(acknowledgement, URL_POSTING).acknowledgement?.text;
    expect(outcome.consents).toEqual([{ questionId: "", text: notice, decision: "given", source: "rule:eightfold:standard-acknowledgement" }]);
    expect(onConsent).toHaveBeenCalledTimes(1);
    expect(decideSubmit).toHaveBeenCalledTimes(1);
    expect(actuator.visited).toEqual(["posting", "form", "acknowledgement", "replaced", "confirmation"]);
    const upload = actuator.performed.findIndex((a) => a.type === "upload");
    expect(actuator.performed[upload]).toMatchObject({ selector: '[id="resume-upload"]', fileRef: "/fixtures/avery-example.pdf" });
    expect(actuator.performed.filter((a) => a.type === "click" && a.selector === '[id="privacy-accept"]')).toHaveLength(1);
  });

  it("fails, without submitting, when the upload stays held behind a dialog that never rendered", async () => {
    const { result, actuator, decideSubmit } = replay({ afterUpload: "held" });
    const outcome = await result;
    expect(outcome.status).toBe("failed");
    expect(outcome.reasons).toContain('"Resume": the page does not show the uploaded file');
    expect(outcome.submitAttempted).toBe(false);
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.performed.some((a) => a.type === "click" && a.selector === '[id="submit-application"]')).toBe(false);
  });

  it("fails, without submitting, when the accepted dialog does not close", async () => {
    const { result, actuator, decideSubmit } = replay({ afterAccept: "acknowledgement" });
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "failed", reasons: ["the acknowledgement dialog did not close after it was accepted"], submitAttempted: false });
    expect(actuator.performed.filter((a) => a.type === "click" && a.selector === '[id="privacy-accept"]')).toHaveLength(1);
    expect(decideSubmit).not.toHaveBeenCalled();
  });

  it("stops for a person on any other notice, accepting nothing", async () => {
    const { result, actuator, handOff, decideSubmit } = replay({ afterUpload: "otherNotice", handOff: () => true });
    const outcome = await result;
    expect(outcome).toMatchObject({ status: "needs-human", humanVerification: { kind: "other" }, submitAttempted: false, consents: [] });
    expect(handOff).toHaveBeenCalledTimes(1);
    expect(actuator.closed).toBe(0);
    expect(decideSubmit).not.toHaveBeenCalled();
    expect(actuator.performed.some((a) => a.type === "click" && a.selector === '[id="privacy-accept"]')).toBe(false);
  });

  it("reports success only on Eightfold's own confirmation", async () => {
    const { result } = replay({ outcome: "replaced" });
    const outcome = await result;
    expect(outcome.status).toBe("failed");
    expect(outcome.reasons).toContain("no confirmation observed after submit");
    expect(outcome.submitAttempted).toBe(true);
    // A thank-you over a still-present form is not a confirmation.
    const thanksOverForm = form.replace("<h1>Apply for Senior Data Engineer</h1>", "<h1>Thank you for applying!</h1>");
    expect(eightfoldDriver.snapshot(thanksOverForm, URL_POSTING).state).toBe("form");
    expect(eightfoldDriver.snapshot(fixture("confirmation"), URL_POSTING)).toMatchObject({
      state: "confirmation", confirmationText: "Thank you for applying!",
    });
  });

  it("refuses to submit a prefilled resume that was not replaced", () => {
    const resume = { id: "example-cv", fileRef: "/fixtures/avery-example.pdf" };
    const review = (html: string, chosen?: typeof resume) => eightfoldDriver.reviewErrors?.(eightfoldDriver.snapshot(html, URL_POSTING), chosen);
    expect(review(replaced, resume)).toEqual([]);
    expect(review(form, resume)).toEqual(["Eightfold: the page does not show the chosen resume (the replacement was not confirmed)"]);
    expect(review(form)).toEqual(["Eightfold: the page shows a prefilled resume and no resume was chosen to replace it"]);
    expect(review(acknowledgement, resume)).toContain("Eightfold: the privacy acknowledgement is still open");
  });

  it("reads a closed posting", () => {
    expect(eightfoldDriver.snapshot(fixture("closed"), URL_POSTING).state).toBe("closed");
  });
});
