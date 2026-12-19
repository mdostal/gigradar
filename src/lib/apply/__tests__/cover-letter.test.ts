import { describe, expect, it } from "vitest";
import { defaultCoverLetterSettings as defaults, recommendCoverLetter } from "../cover-letter.js";

describe("cover letter recommendations", () => {
  const posting = { title: "Engineer" };
  const profile = { name: "Applicant", roles: ["Engineer"], skills: ["TypeScript"], timezone: "UTC" };

  it("fills required fields and text boxes even on volume channels with a named contact", () => {
    expect(recommendCoverLetter({ ...defaults, recipient: "Dana", form: "required" }, posting, "linkedin-easy-apply").choice).toBe("write");
    expect(recommendCoverLetter({ ...defaults, form: "text box" }, posting, "linkedin-easy-apply").choice).toBe("write");
  });

  it("uses a note for a named recipient and skips optional volume uploads unless the owner marks interest", () => {
    expect(recommendCoverLetter({ ...defaults, recipient: "Dana" }, posting, "direct").choice).toBe("short note");
    const optional = { ...defaults, form: "optional upload" as const };
    expect(recommendCoverLetter(optional, posting, "linkedin-easy-apply").choice).toBe("skip");
    expect(recommendCoverLetter({ ...optional, interested: true }, posting, "linkedin-easy-apply").choice).toBe("write");
  });

  it("accounts for pay, seniority, and requirements absent from the resume", () => {
    expect(recommendCoverLetter(defaults, { ...posting, matchBand: "in-band" }, "direct").reason).toMatch(/pay/);
    expect(recommendCoverLetter(defaults, { title: "Senior Engineer" }, "direct").reason).toMatch(/senior/);
    const withRequirements = { ...posting, description: "Requirements: TypeScript, Python" };
    expect(recommendCoverLetter(defaults, withRequirements, "direct", profile, undefined, "Engineer, TypeScript").reason).toMatch(/requirement/);
    expect(recommendCoverLetter(defaults, withRequirements, "direct", profile, undefined, "Engineer, TypeScript, Python").choice).toBe("skip");
  });
});
