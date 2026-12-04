import { describe, expect, it, vi } from "vitest";
import type { ApplyKnowledge } from "../answers.js";
import { runApplyItem, type ApplyDeps, type ApplyItem } from "../run.js";
import { createFixtureActuator, type FixtureActuatorOptions } from "../testing/fixture-actuator.js";
import type { ApplyResult, AtsDriver, FillAction, FormQuestion, FormSnapshot } from "../types.js";

// A stub ATS whose "HTML" is a JSON snapshot. It keeps these tests about the
// run loop; the Greenhouse tests run the same loop over real markup.
const stubDriver: AtsDriver = {
  id: "stub",
  label: "Stub ATS",
  matches: (url) => new URL(url).hostname === "jobs.example.com",
  snapshot: (html, url) => ({ driverId: "stub", url, questions: [], errors: [], ...(JSON.parse(html) as Partial<FormSnapshot>) }) as FormSnapshot,
  plan: (_snapshot, answers) =>
    answers.map((a): FillAction =>
      a.question.kind === "file"
        ? { type: "upload", questionId: a.question.id, selector: a.question.selector, fileRef: a.value }
        : a.question.kind === "consent"
          ? { type: "check", questionId: a.question.id, selector: a.question.selector, checked: a.value === "checked" }
          : { type: "type", questionId: a.question.id, selector: a.question.selector, value: a.value },
    ),
  submitAction: (snapshot) => (snapshot.questions.length > 0 ? { type: "click", questionId: "", selector: "#submit" } : null),
};

function q(id: string, label: string, over: Partial<FormQuestion> = {}): FormQuestion {
  return { id, label, kind: "text", required: true, control: "native", selector: `#${id}`, ...over };
}

const QUESTIONS: FormQuestion[] = [
  q("first", "First Name"),
  q("email", "Email", { kind: "email" }),
  q("resume", "Resume/CV", { kind: "file" }),
  q("auth", "Are you legally authorized to work in the United States?"),
  q("consent", "I agree to the Example Corp privacy policy", { kind: "consent" }),
  q("pronouns", "Pronouns", { required: false, currentValue: "prefilled by the page" }),
];

const page = (snapshot: Partial<FormSnapshot>): string => JSON.stringify(snapshot);
const FORM = page({ state: "form", questions: QUESTIONS });
const CONFIRMATION = page({ state: "confirmation", confirmationText: "Thank you for applying to Example Corp." });

const knowledge: ApplyKnowledge = {
  profile: { firstName: "Alex", email: "alex@example.com" },
  recall: () => [
    { topic: "work-authorization", question: "Are you legally authorized to work in the United States?", answer: "Yes, authorized" },
    { topic: "privacy-consent", question: "I agree to the Example Corp privacy policy", answer: "Yes" },
  ],
};

const ITEM: ApplyItem = {
  gigKey: "stub:1",
  url: "https://jobs.example.com/apply/1",
  company: "Example Corp",
  role: "Staff Engineer",
  resume: { id: "resume-eng", fileRef: "/files/resume-eng.pdf" },
};

const isSubmit = (a: FillAction) => a.type === "click" && a.selector === "#submit";

function setup(actuatorOptions: Partial<FixtureActuatorOptions> = {}, over: Partial<ApplyDeps> = {}) {
  const actuator = createFixtureActuator({
    states: { form: FORM, confirmation: CONFIRMATION },
    initial: "form",
    transition: (_state, action) => (isSubmit(action) ? "confirmation" : undefined),
    ...actuatorOptions,
  });
  const ends: ApplyResult[] = [];
  const deps: ApplyDeps = {
    resolveDriver: (url) => (stubDriver.matches(url) ? stubDriver : undefined),
    actuator,
    knowledge,
    decideSubmit: () => ({ allowed: true, reasons: [] }),
    onAttemptEnd: (_item, result) => void ends.push(result),
    settle: { attempts: 3, delayMs: 0, sleep: async () => {} },
    ...over,
  };
  return { actuator, deps, ends };
}

describe("runApplyItem", () => {
  it("fills, submits and reports the observed confirmation", async () => {
    const consents = vi.fn();
    const starts = vi.fn();
    const { actuator, deps, ends } = setup({}, { onConsent: consents, onAttemptStart: starts });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("submitted");
    expect(result.confirmation).toBe("Thank you for applying to Example Corp.");
    expect(result.driverId).toBe("stub");
    expect(result.submitAttempted).toBe(true);
    expect(result.resumeUsed).toBe("resume-eng");
    expect(result.answersUsed).toEqual([
      { questionId: "first", label: "First Name", source: "profile:firstName" },
      { questionId: "email", label: "Email", source: "profile:email" },
      { questionId: "resume", label: "Resume/CV", source: "resume:resume-eng" },
      { questionId: "auth", label: "Are you legally authorized to work in the United States?", source: "answer:work-authorization" },
      { questionId: "consent", label: "I agree to the Example Corp privacy policy", source: "answer:privacy-consent" },
    ]);
    expect(result.consents).toEqual([
      { questionId: "consent", text: "I agree to the Example Corp privacy policy", decision: "given", source: "answer:privacy-consent" },
    ]);
    expect(consents).toHaveBeenCalledTimes(1);
    expect(starts).toHaveBeenCalledWith(ITEM, "stub");
    // The optional question with no answer is left empty and reported without the page's value.
    expect(result.unanswered.map((u) => u.id)).toEqual(["pronouns"]);
    expect(result.unanswered[0]).not.toHaveProperty("currentValue");

    expect(actuator.performed.map((a) => a.type)).toEqual(["type", "type", "upload", "type", "check", "click"]);
    expect(actuator.opened).toEqual([ITEM.url]);
    expect(actuator.closed).toBe(1);
    expect(ends).toEqual([result]);
  });

  it("puts no answer value in the result", async () => {
    const { deps } = setup();
    const result = await runApplyItem(ITEM, deps);
    const text = JSON.stringify(result);
    for (const value of ["Alex", "alex@example.com", "/files/resume-eng.pdf", "Yes, authorized", "prefilled by the page"]) {
      expect(text).not.toContain(value);
    }
  });

  it("stops on a duplicate before opening anything", async () => {
    const { actuator, deps, ends } = setup({}, { findDuplicate: () => ({ reason: "applied to Example Corp / Staff Engineer on 2026-01-05" }) });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "duplicate", reasons: ["applied to Example Corp / Staff Engineer on 2026-01-05"] });
    expect(actuator.opened).toEqual([]);
    expect(actuator.closed).toBe(0);
    expect(ends).toHaveLength(1);
  });

  it("skips a url no driver matches, with the reason", async () => {
    const { actuator, deps, ends } = setup();

    const result = await runApplyItem({ ...ITEM, url: "https://unknown.example.org/job/9" }, deps);

    expect(result.status).toBe("skipped");
    expect(result.reasons[0]).toMatch(/no ATS driver matches/);
    expect(actuator.opened).toEqual([]);
    expect(ends).toHaveLength(1);
  });

  it.each([
    ["closed", "closed"],
    ["already-applied", "duplicate"],
    ["rate-limited", "rate-limited"],
  ] as const)("maps a page in state %s to %s and fills nothing", async (state, status) => {
    const { actuator, deps } = setup({ states: { form: page({ state }) } });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe(status);
    expect(actuator.performed).toEqual([]);
    expect(actuator.closed).toBe(1);
  });

  it("reports human verification on open as needs-human with its kind", async () => {
    const { deps } = setup({ states: { form: page({ state: "human-verification", humanVerification: { kind: "cloudflare", detail: "checking your browser" } }) } });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "needs-human", reasons: ["human verification required: cloudflare (checking your browser)"], submitAttempted: false });
  });

  it("stops at a required question with no saved answer: nothing filled, nothing submitted", async () => {
    const needs = vi.fn();
    const decide = vi.fn(() => ({ allowed: true, reasons: [] }));
    const questions = [...QUESTIONS, q("visa", "Will you now or in the future require visa sponsorship?"), q("notice", "Notice period", { currentValue: "30" })];
    const { actuator, deps } = setup({ states: { form: page({ state: "form", questions }), confirmation: CONFIRMATION } }, { onNeedsAnswer: needs, decideSubmit: decide });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("needs-answer");
    expect(result.reasons).toEqual([
      'required question has no saved answer: "Will you now or in the future require visa sponsorship?"',
      'required question has no saved answer: "Notice period"',
    ]);
    expect(needs.mock.calls.map((c) => (c[0] as FormQuestion).label)).toEqual(["Will you now or in the future require visa sponsorship?", "Notice period"]);
    expect(needs.mock.calls[1]?.[0]).not.toHaveProperty("currentValue");
    expect(result.unanswered.map((u) => u.id)).toEqual(["pronouns", "visa", "notice"]);
    expect(result.answersUsed).toEqual([]);
    expect(actuator.performed).toEqual([]);
    expect(decide).not.toHaveBeenCalled();
  });

  it("fills but does not submit when the submit decision says no", async () => {
    const { actuator, deps } = setup({}, { decideSubmit: async () => ({ allowed: false, reasons: ["submit policy: manual"] }) });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "filled", reasons: ["submit policy: manual"], submitAttempted: false });
    expect(result.confirmation).toBeUndefined();
    expect(result.answersUsed).toHaveLength(5);
    expect(actuator.performed.some(isSubmit)).toBe(false);
    expect(actuator.state).toBe("form");
  });

  it("fails with the errors the form shows after the fill, before asking to submit", async () => {
    const decide = vi.fn(() => ({ allowed: true, reasons: [] }));
    const { actuator, deps } = setup(
      {
        states: { form: FORM, errors: page({ state: "form", questions: QUESTIONS, errors: ["Enter a valid email address."] }) },
        transition: (_state, action) => (action.type === "check" ? "errors" : undefined),
      },
      { decideSubmit: decide },
    );

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "failed", reasons: ["Enter a valid email address."], submitAttempted: false });
    expect(decide).not.toHaveBeenCalled();
    expect(actuator.performed.some(isSubmit)).toBe(false);
  });

  it("fails when a choice the resolver could not check does not show as selected", async () => {
    const select = q("auth", "Are you legally authorized to work in the United States?", { kind: "select", control: "react-select" });
    const questions = [select];
    const filledWrong = [{ ...select, currentValue: "No" }];
    const { deps } = setup({
      states: { form: page({ state: "form", questions }), wrong: page({ state: "form", questions: filledWrong }) },
      transition: () => "wrong",
    });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("failed");
    expect(result.reasons).toEqual(['"Are you legally authorized to work in the United States?": the selected value is not the saved answer']);
  });

  it("reports a security check after submit as needs-human, with the submit recorded as attempted", async () => {
    const { deps } = setup({
      states: { form: FORM, code: page({ state: "human-verification", humanVerification: { kind: "security-code" } }) },
      transition: (_state, action) => (isSubmit(action) ? "code" : undefined),
    });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "needs-human", reasons: ["human verification required: security-code"], submitAttempted: true });
    expect(result.confirmation).toBeUndefined();
  });

  it("fails when no confirmation shows after submit, and never calls it submitted", async () => {
    const sleep = vi.fn(async () => {});
    const { deps } = setup({ transition: () => undefined }, { settle: { attempts: 3, delayMs: 5, sleep } });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "failed", reasons: ["no confirmation observed after submit"], submitAttempted: true });
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("waits for a confirmation that takes a moment to show", async () => {
    let reads = 0;
    const { actuator, deps } = setup({ transition: () => undefined });
    const html = actuator.html.bind(actuator);
    actuator.html = async () => (actuator.performed.some(isSubmit) && ++reads >= 2 ? CONFIRMATION : html());

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("submitted");
  });

  it("fails with the form's errors when the submit is rejected", async () => {
    const { deps } = setup({
      states: { form: FORM, rejected: page({ state: "form", questions: QUESTIONS, errors: ["Resume is required."] }) },
      transition: (_state, action) => (isSubmit(action) ? "rejected" : undefined),
    });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("failed");
    expect(result.reasons).toEqual(["no confirmation observed after submit", "Resume is required."]);
  });

  it("turns an actuator failure into a failed result, without the value, and still closes", async () => {
    const { actuator, deps, ends } = setup({
      failOn: (action) => (action.type === "type" && action.questionId === "email" ? `could not type "alex@example.com" into #email` : undefined),
    });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "failed", reasons: ['could not type "[redacted]" into #email'], submitAttempted: false });
    expect(actuator.closed).toBe(1);
    expect(ends).toHaveLength(1);
  });

  it("turns a driver failure into a failed result", async () => {
    const { actuator, deps, ends } = setup({ states: { form: "not json" } });

    const result = await runApplyItem(ITEM, deps);

    expect(result.status).toBe("failed");
    expect(result.reasons).toHaveLength(1);
    expect(actuator.closed).toBe(1);
    expect(ends).toHaveLength(1);
  });

  it("fails when the form has no submit control", async () => {
    const noSubmit: AtsDriver = { ...stubDriver, submitAction: () => null };
    const { deps } = setup({}, { resolveDriver: () => noSubmit });

    const result = await runApplyItem(ITEM, deps);

    expect(result).toMatchObject({ status: "failed", reasons: ["no submit control found on the form"], submitAttempted: false });
  });
});
