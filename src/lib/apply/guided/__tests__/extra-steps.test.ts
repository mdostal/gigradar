import { expect, it } from "vitest";
import { findExtraSteps } from "../extra-steps.js";

it("finds commands, keywords, emails and tasks a posting asks for, in order", () => {
  const posting = [
    "Acme builds invoicing software for small teams.",
    "Our team writes command-line tools.",
    "Run the following command in your terminal: curl https://jobs.example/hi.",
    "Please include the word pineapple in your cover letter.",
    "Send your portfolio to jobs@example.test.",
    "Complete the short quiz linked below before applying.",
  ].join("\n");
  expect(findExtraSteps(posting).map(s => [s.id, s.kind])).toEqual([
    ["extra-1", "command"], ["extra-2", "keyword"], ["extra-3", "email"], ["extra-4", "task"],
  ]);
});

it("finds nothing in an ordinary posting and caps the quote", () => {
  expect(findExtraSteps("We are hiring a senior engineer. Remote friendly.")).toEqual([]);
  expect(findExtraSteps(undefined)).toEqual([]);
  const long = "Before applying, " + "x".repeat(400);
  expect(findExtraSteps(long)[0]!.quote.length).toBe(300);
});
