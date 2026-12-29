// PANT-3920: a failed submit that dropped the resume. Invented fixture.
import { expect, it } from "vitest";
import type { FillAction, FormQuestion, FormSnapshot, ResolvedAnswer } from "../../engine/types.js";
import { checkAfterFailedSubmit } from "../recover.js";

const q = (id: string, label: string, kind: FormQuestion["kind"], extra: Partial<FormQuestion> = {}): FormQuestion =>
  ({ id, label, kind, required: true, control: "native", selector: `#${id}`, ...extra });

const resumeQ = q("resume", "Resume/CV", "file");
const phoneQ = q("phone", "Phone", "tel");
const whyQ = q("why", "Why do you want to work here?", "textarea");
const answers: ResolvedAnswer[] = [
  { question: resumeQ, value: "/tmp/resumes/invented-cv.pdf", source: "resume:r1" },
  { question: phoneQ, value: "555-010-0199", source: "profile:phone" },
  { question: whyQ, value: "I like invoices", source: "answer:why" },
];
const driver = {
  plan: (_s: FormSnapshot, list: ResolvedAnswer[]): FillAction[] => list.map(a => a.question.kind === "file"
    ? { type: "upload", questionId: a.question.id, selector: a.question.selector, fileRef: a.value }
    : { type: "type", questionId: a.question.id, selector: a.question.selector, value: a.value }),
};

it("finds the dropped resume, plans its upload and redacts values from page errors", () => {
  const snapshot: FormSnapshot = {
    driverId: "fixture", url: "https://ats.example/apply", state: "form",
    questions: [{ ...resumeQ, shownFile: "" }, { ...phoneQ, currentValue: "555-010-0199" }, { ...whyQ, currentValue: "I like invoices" }],
    errors: ["Resume is required", "Phone 555-010-0199 looks fine"],
  };
  const check = checkAfterFailedSubmit(driver, snapshot, answers);
  expect(check.lost).toEqual(["resume"]);
  expect(check.restore).toEqual([{ type: "upload", questionId: "resume", selector: "#resume", fileRef: "/tmp/resumes/invented-cv.pdf" }]);
  expect(check.manual).toEqual([]);
  expect(check.pageErrors).toEqual(["Resume is required", "Phone [answer] looks fine"]);
  expect(JSON.stringify(check.pageErrors)).not.toContain("555");
});

it("names fields gone from the page for the owner and unknown ones as unverified", () => {
  const snapshot: FormSnapshot = {
    driverId: "fixture", url: "u", state: "form", errors: [],
    questions: [{ ...resumeQ, shownFile: "invented-cv.pdf" }, phoneQ],
  };
  const check = checkAfterFailedSubmit(driver, snapshot, answers);
  expect(check.lost).toEqual(["Why do you want to work here?"]);
  expect(check.manual).toEqual(["Why do you want to work here?"]);
  expect(check.unverified).toEqual(["phone"]);
});
