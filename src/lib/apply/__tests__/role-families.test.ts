// A resume rule can name a built-in role family (PANT-3062): a teaching or
// faculty listing gets the owner's teaching resume, not the default variant.
import { describe, expect, it } from "vitest";
import { ResumeRuleSchema } from "../../config/schema.js";
import { chooseResume } from "../resume-choice.js";
import { inRoleFamily } from "../role-families.js";

const profile = {
  resumes: [
    { id: "fractional", label: "Fractional CTO", path: "fractional.pdf", uploadedAt: "2026-01-01T00:00:00.000Z" },
    { id: "teaching", label: "Teaching", path: "teaching.pdf", uploadedAt: "2026-01-01T00:00:00.000Z" },
  ],
  resumeRules: [{ roleFamily: "teaching" as const, resumeId: "teaching" }],
  defaultResumeId: "fractional",
};

describe("role families", () => {
  it.each([
    "Adjunct Faculty, Computer Science",
    "Lecturer in Software Engineering",
    "Coding Bootcamp Instructor (Part-time)",
    "Assoc. Prof. of Information Systems",
    "Online Tutor - Python",
    "Curriculum Developer, Cloud",
  ])("puts %s in teaching", (title) => {
    expect(inRoleFamily("teaching", title)).toBe(true);
  });

  it.each(["Fractional CTO", "Staff Software Engineer", "Head of Platform Engineering"])("keeps %s out of teaching", (title) => {
    expect(inRoleFamily("teaching", title)).toBe(false);
  });

  it("chooses the teaching resume for a faculty listing, even with no description", () => {
    const choice = chooseResume({ title: "Adjunct Faculty, Computer Science", description: "" }, profile);
    expect(choice).toMatchObject({ resumeId: "teaching", source: "rule", ruleNumber: 1 });
    expect(choice.reason).toContain("Teaching / faculty role");
  });

  it("leaves other listings to the default", () => {
    expect(chooseResume({ title: "Fractional CTO", description: "Lead a platform team." }, profile)).toMatchObject({ resumeId: "fractional", source: "default" });
  });

  it("accepts a rule with only a role family, and rejects an unknown family", () => {
    expect(ResumeRuleSchema.safeParse({ roleFamily: "teaching", resumeId: "teaching" }).success).toBe(true);
    expect(ResumeRuleSchema.safeParse({ roleFamily: "astronaut", resumeId: "teaching" }).success).toBe(false);
    expect(ResumeRuleSchema.safeParse({ resumeId: "teaching" }).success).toBe(false);
  });
});
