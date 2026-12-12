// Tests for the interview Server Actions (PANT-2179), in ../actions.ts.
// Mocks the engine so this exercises only the ActionResult wrapping: a
// voice transcript and a control pass straight through, and an engine
// error comes back as a message instead of a throw.
import { describe, expect, it, vi } from "vitest";

const continueMock = vi.fn();
const decideMock = vi.fn();
vi.mock("@/lib/career-graph/live-interview", () => ({
  completeCareerInterview: vi.fn(),
  continueCareerInterview: (...args: unknown[]) => continueMock(...args),
  decideInterviewProposals: (...args: unknown[]) => decideMock(...args),
  getCareerInterview: vi.fn(),
  resumeCareerInterview: vi.fn(),
  startCareerInterview: vi.fn(),
}));

import { continueInterviewAction, decideProposalsAction } from "../actions";

describe("interview actions", () => {
  it("passes a voice transcript and a control through to the engine", async () => {
    continueMock.mockReturnValue({ question: null, pendingProposals: [] });
    const result = await continueInterviewAction({ sessionId: 4, transcript: "um so we cut p95 by 40%", control: "keep_going" });
    expect(continueMock).toHaveBeenCalledWith({ sessionId: 4, transcript: "um so we cut p95 by 40%", control: "keep_going" });
    expect(result.ok).toBe(true);
  });

  it("passes attachTo through, so an answer to a question with no node can be saved", async () => {
    continueMock.mockReturnValue({ question: null, pendingProposals: [] });
    const input = { sessionId: 4, answer: "I built a hash map in C.", attachTo: { kind: "coursework" as const, name: "Data Structures (CS 201)" } };
    await continueInterviewAction(input);
    expect(continueMock).toHaveBeenLastCalledWith(input);
  });

  it("returns an engine error as a message, never a throw", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    decideMock.mockImplementation(() => {
      throw new Error("No proposal 9 in interview 4");
    });
    const result = await decideProposalsAction({ sessionId: 4, confirm: [9] });
    expect(result).toEqual({ ok: false, error: "No proposal 9 in interview 4" });
  });
});
