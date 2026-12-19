// PANT-1966: verdicts from the owner's assessment policy. Invented roles and invites.
import { describe, expect, it } from "vitest";
import { AssessmentPolicySchema } from "../../config/schema.js";
import type { AssessmentPolicy } from "../../types.js";
import { extractAssessment, type AssessmentDetails } from "../briefing.js";
import { assessmentReplyDraft, assessmentVerdict, weekendConflict } from "../policy.js";

const at = "2026-02-03T15:00:00.000Z";
const details = (text: string): AssessmentDetails => {
  const found = extractAssessment(text, { relativeTo: Date.parse(at), domains: [] });
  if (!found) throw new Error(`no assessment in: ${text}`);
  return found;
};
const quiz = details("Please complete the quiz within 48 hours: a 3 hour time limit, algorithms in Python, one sitting, no going back, anti-cheat on.");
const policy: AssessmentPolicy = {
  maxMinutes: 90, acceptedKinds: ["take-home", "system-design"],
  exceptions: { researchRoles: true, usesTestedSkills: true, minHourlyRate: 150, minAnnualPay: 250_000, interestTags: ["robotics"], companies: ["Named Labs"] },
};
const context = { observedAt: at, humanContact: false };

describe("assessmentVerdict", () => {
  it("asks when no policy is set", () => {
    expect(assessmentVerdict(quiz, undefined, {}, context).verdict).toBe("ask");
  });

  it("declines a test outside the accepted kinds and length, with reasons", () => {
    expect(assessmentVerdict(quiz, policy, { title: "Engineering Manager" }, context)).toEqual({
      verdict: "decline", reply: "decline",
      reasons: ["Algorithmic puzzle is not an accepted kind.", "3 hours is over the 90 minutes maximum.", "One sitting.", "No going back between sections.", "Anti-cheat monitoring."],
    });
  });

  it.each([
    ["research role", { title: "Research Scientist" }, /role is research/],
    ["tested skills", { title: "Backend Engineer", description: "Python services and algorithms" }, /uses the tested skills \(Python, algorithm\)/],
    ["hourly pay", { title: "Manager", rate: { max: 175, unit: "hour" } }, /175\/hour meets the 150\/hour/],
    ["annual pay", { title: "Manager", rate: { min: 260_000, unit: "year" } }, /260000\/year meets/],
    ["interest tag", { title: "Robotics Lead" }, /interest tags \(robotics\)/],
    ["named company", { title: "Manager", company: "named labs" }, /named labs is a named company/],
  ])("takes the test when an exception holds: %s", (_name, role, reason) => {
    const verdict = assessmentVerdict(quiz, policy, role, context);
    expect(verdict.verdict).toBe("take");
    expect(verdict.reasons.join(" ")).toMatch(reason);
  });

  it("asks when the invite does not say what it is, and takes one inside the policy", () => {
    const vague = details("Please complete the assessment within 72 hours.");
    expect(assessmentVerdict(vague, policy, { title: "Manager" }, context)).toEqual({
      verdict: "ask", reasons: ["The invite does not say what kind of test it is.", "The invite does not state a time cap or typical time."],
    });
    const takeHome = details("Please complete the take-home assignment within 5 days. It should take about 60 minutes.");
    expect(assessmentVerdict(takeHome, policy, { title: "Manager" }, context).verdict).toBe("take");
    expect(assessmentVerdict(takeHome, { requireConversationFirst: true }, {}, { observedAt: at, humanContact: null }).verdict).toBe("ask");
  });
});

describe("weekday-only windows", () => {
  const friday = "2026-02-06T15:00:00.000Z";
  const invite = (text: string, observedAt: string) => extractAssessment(text, { relativeTo: Date.parse(observedAt), domains: [] })!;

  it("declines a Friday invite with a 48-hour deadline whatever the exceptions say", () => {
    const fridayInvite = invite("Please complete the take-home assessment within 48 hours.", friday);
    const verdict = assessmentVerdict(fridayInvite, { ...policy, weekdaysOnly: true }, { company: "Named Labs" }, { observedAt: friday });
    expect(verdict).toEqual({ verdict: "decline", reply: "weekday", reasons: ["The policy allows weekday windows only. The deadline falls on a Sunday."] });
    expect(assessmentVerdict(fridayInvite, { weekdaysOnly: true, weekendReply: "withdraw" }, {}, { observedAt: friday }).reply).toBe("withdraw");
  });

  it("reads the weekend in the owner's zone, and leaves a weekday window alone", () => {
    // Due Monday 03:00 UTC: still Sunday evening in Los Angeles.
    const late = invite("Please complete the assessment within 60 hours.", friday);
    expect(weekendConflict(late, friday, "UTC")).toMatch(/only \d+ weekday hours/);
    expect(weekendConflict(late, friday, "America/Los_Angeles")).toBe("The deadline falls on a Sunday.");
    const tuesday = invite("Please complete the assessment within 48 hours.", at);
    expect(weekendConflict(tuesday, at)).toBeUndefined();
  });
});

describe("assessmentReplyDraft", () => {
  it("declines the test and offers job-relevant alternatives", () => {
    const draft = assessmentReplyDraft("decline", quiz, { title: "Engineering Manager" }, { alternatives: ["walkthrough", "system-design", "paid-trial"] });
    expect(draft).toContain("invitation to the algorithmic puzzle for the Engineering Manager role");
    expect(draft).toMatch(/walkthrough of real work I have shipped.*system-design conversation.*or a short paid trial/s);
  });

  it("asks for a weekday window, or withdraws", () => {
    expect(assessmentReplyDraft("weekday", quiz, {}, undefined)).toMatch(/Could you move the deadline to a weekday/);
    expect(assessmentReplyDraft("withdraw", quiz, {}, undefined)).toMatch(/withdrawing my application/);
  });
});

describe("AssessmentPolicySchema", () => {
  it("accepts the documented policy and rejects unknown kinds or keys", () => {
    expect(AssessmentPolicySchema.safeParse({ ...policy, weekdaysOnly: true, weekendReply: "withdraw", alternatives: ["paid-trial"] }).success).toBe(true);
    expect(AssessmentPolicySchema.safeParse({ acceptedKinds: ["trivia"] }).success).toBe(false);
    expect(AssessmentPolicySchema.safeParse({ maxMinute: 60 }).success).toBe(false);
  });
});
