// PANT-3920 (#722): guided mode's order, extra-step gate, human-check rules,
// sent evidence and the failed-submit account. Invented fixtures only.
import { describe, expect, it } from "vitest";
import { findExtraSteps } from "../extra-steps.js";
import {
  GuidedError, HUMAN_CHECK_REFUSAL_LIMIT, addWaiting, guidedView, markStep, reportSubmit, resolveCurrent,
  setTarget, startGuided, type GuidedApplication, type GuidedState,
} from "../session.js";

const now = "2026-03-01T10:00:00.000Z";
const app = (n: number, extra: Partial<GuidedApplication> = {}): GuidedApplication => ({
  gigKey: `board:${n}`, episodeId: `2026-02-0${n}T00:00:00.000Z`, company: `Acme ${n}`, role: `Engineer ${n}`,
  reason: "form-tool-failure", ...extra,
});

/** Do every step an owner and agent would, up to the site's answer. */
function walk(state: GuidedState): GuidedState {
  let s = state;
  for (;;) {
    const step = guidedView(s).currentStep;
    if (!step) return s;
    s = markStep(s, s.current!.app.gigKey, step.id, step.who);
  }
}

describe("guided session order", () => {
  it("finishes three waiting applications in a row, opening each only after the last is resolved", () => {
    let s = startGuided([app(1), app(2), app(3)], now);
    expect(guidedView(s).application?.gigKey).toBe("board:1");
    expect(guidedView(s).progress).toEqual({ done: 0, total: 3 });
    // The second one cannot be worked on while the first is open.
    expect(() => markStep(s, "board:2", "fill", "agent")).toThrow(/Finish Acme 1/);

    s = walk(s);
    expect(guidedView(s).waitingForConfirmation).toBe(true);
    expect(guidedView(s).application?.gigKey).toBe("board:1");
    s = reportSubmit(s, "board:1", { kind: "success-page", url: "https://ats.example/thanks" }, now);
    expect(guidedView(s).application?.gigKey).toBe("board:2");

    s = resolveCurrent(s, "board:2", "skipped", now, "pay too low");
    expect(guidedView(s).application?.gigKey).toBe("board:3");

    s = walk(s);
    s = reportSubmit(s, "board:3", { kind: "confirmation-email", messageId: "msg-1" }, now);
    const view = guidedView(s);
    expect(view.finished).toBe(true);
    expect(view.progress).toEqual({ done: 3, total: 3 });
    expect(s.outcomes.map(o => [o.gigKey, o.outcome])).toEqual([["board:1", "sent"], ["board:2", "skipped"], ["board:3", "sent"]]);
  });

  it("goes in step order and numbers the steps", () => {
    const s = startGuided([app(1, { questions: ["Why us?"] })], now);
    const view = guidedView(s);
    expect(view.steps.map(st => [st.n, st.id])).toEqual([[1, "fill"], [2, "owner-fix"], [3, "answer-1"], [4, "review"], [5, "submit"]]);
    expect(() => markStep(s, "board:1", "review", "agent")).toThrow(/Do step 1 first/);
  });

  it("does not add an application again once it is in the session or finished", () => {
    let s = startGuided([app(1), app(1)], now);
    expect(s.waiting).toHaveLength(0);
    s = resolveCurrent(s, "board:1", "skipped", now, "no");
    expect(addWaiting(s, [app(1)], now)).toBe(s);
    s = addWaiting(s, [app(2)], now);
    expect(guidedView(s).application?.gigKey).toBe("board:2");
  });

  it("highlights the control set for the current step", () => {
    let s = startGuided([app(1)], now);
    s = setTarget(s, "board:1", "fill", "#first_name");
    expect(guidedView(s).highlight).toBe("#first_name");
    s = markStep(s, "board:1", "fill", "agent");
    expect(guidedView(s).highlight).toBeNull();
  });
});

describe("extra-step gate", () => {
  const posting = "We build tools. Before applying, run `npx acme-check` in your terminal and paste the output.";
  it("finds the extra step and keeps submit unreachable until the owner marks it done", () => {
    const extraSteps = findExtraSteps(posting);
    expect(extraSteps).toHaveLength(1);
    let s = startGuided([app(1, { extraSteps })], now);
    s = markStep(s, "board:1", "fill", "agent");
    s = markStep(s, "board:1", "owner-fix", "owner");
    // Submit is refused while the extra step is open, and so is jumping past it.
    expect(() => markStep(s, "board:1", "submit", "agent")).toThrow(/before applying/);
    expect(() => markStep(s, "board:1", "submit", "owner")).toThrow(/before applying/);
    expect(() => markStep(s, "board:1", "review", "agent")).toThrow(/Do step 3 first/);
    // The agent cannot mark it for the owner.
    expect(() => markStep(s, "board:1", "extra-1", "agent")).toThrow(/owner/);
    expect(guidedView(s).currentStep).toMatchObject({ id: "extra-1", who: "owner", quote: expect.stringContaining("npx acme-check") });
    s = markStep(s, "board:1", "extra-1", "owner");
    s = markStep(s, "board:1", "review", "agent");
    s = markStep(s, "board:1", "submit", "agent");
    expect(guidedView(s).waitingForConfirmation).toBe(true);
  });
});

describe("human checks and evidence", () => {
  it("never lets the agent mark a human check", () => {
    let s = startGuided([app(1, { reason: "captcha" })], now);
    s = markStep(s, "board:1", "fill", "agent");
    expect(() => markStep(s, "board:1", "human-check", "agent")).toThrow(/never solves/);
  });

  it("records sent only with a success page URL or a confirmation email id", () => {
    const s = walk(startGuided([app(1)], now));
    expect(() => reportSubmit(s, "board:1", { kind: "success-page", url: " " }, now)).toThrow(GuidedError);
    expect(() => reportSubmit(s, "board:1", { kind: "confirmation-email", messageId: "" }, now)).toThrow(GuidedError);
    const failed = reportSubmit(s, "board:1", { kind: "failed" }, now);
    expect(failed.outcomes).toHaveLength(0);
  });

  it("blocks after the site refuses the completed human check twice and does not bring it up again", () => {
    let s = startGuided([app(1, { reason: "captcha" }), app(2)], now);
    s = walk(s);
    s = reportSubmit(s, "board:1", { kind: "human-check-refused" }, now);
    expect(guidedView(s).currentStep?.id).toBe("human-check");
    expect(guidedView(s).message).toMatch(/once more/);
    s = walk(s);
    s = reportSubmit(s, "board:1", { kind: "human-check-refused" }, now);
    expect(HUMAN_CHECK_REFUSAL_LIMIT).toBe(2);
    expect(s.outcomes[0]).toMatchObject({ gigKey: "board:1", outcome: "blocked" });
    expect(s.outcomes[0]!.reason).toMatch(/blocked, not sent/);
    expect(guidedView(s).application?.gigKey).toBe("board:2");
    expect(addWaiting(s, [app(1, { reason: "captcha" })], now).waiting).toHaveLength(0);
  });

  it("adds a human check when one appears only after the submit", () => {
    let s = walk(startGuided([app(1)], now));
    s = reportSubmit(s, "board:1", { kind: "human-check-refused" }, now);
    const ids = guidedView(s).steps.map(st => st.id);
    expect(ids.indexOf("human-check")).toBe(ids.indexOf("review") - 1);
  });

  it("after a failed submit that dropped the resume, reopens the review and says what failed", () => {
    let s = walk(startGuided([app(1)], now));
    s = reportSubmit(s, "board:1", { kind: "failed", detail: "Resume is required", lost: ["resume", "phone"], restored: ["phone"] }, now);
    const view = guidedView(s);
    expect(view.currentStep?.id).toBe("review");
    expect(view.message).toBe("The submit did not go through. The page says: Resume is required The form lost: resume, phone. The agent put back: phone. Still missing: resume.");
    expect(s.current!.failedSubmits).toBe(1);
  });
});
