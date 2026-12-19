import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

test("Apply displays saved forms and answers a reported question in place", async ({ page }) => {
  const { reportBrowserApply } = await import("../../src/lib/apply/browser-report");
  const { closeDb, listApplicantAnswers, listApplyQueue } = await import("../../src/lib/store");
  const observedAt = new Date().toISOString();
  const platform = "linkedin-easy-apply";
  const question = "Can you work Eastern hours?";
  reportBrowserApply({
    reportId: "apply-e2e-filled",
    observedAt,
    platform,
    status: "filled",
    gigKey: "braintrust:e2e-1",
    reserveSlots: 2,
  });
  reportBrowserApply({
    reportId: "apply-e2e-question",
    observedAt,
    platform,
    status: "needs-answer",
    gigKey: "braintrust:e2e-2",
    questions: [{ label: question, kind: "select", options: ["Yes", "No"] }],
  });
  reportBrowserApply({ reportId: "apply-e2e-limit", observedAt, platform, status: "rate-limited" });
  closeDb();

  await page.goto("/apply");
  const saved = page.getByRole("region", { name: /Filled, not sent/ });
  await expect(saved.getByRole("link", { name: "Fractional CTO at Acme" })).toBeVisible();
  const questions = page.getByRole("region", { name: "Questions for you (1)" });
  await expect(questions.getByText(question, { exact: true })).toBeVisible();
  await expect(questions.getByRole("link", { name: "Fractional CTO at Northwind" })).toHaveAttribute("href", "https://example.test/e2e-2");
  const budget = page.getByRole("row", { name: /linkedin-easy-apply/ });
  await expect(budget.getByRole("cell").nth(6)).toHaveText(/^2/);
  await expect(budget.getByRole("cell").nth(7)).toContainText("UTC");

  await questions.getByLabel("Your answer").selectOption("Yes");
  await questions.getByRole("button", { name: "Save answer and requeue" }).click();
  await expect(page.getByRole("heading", { name: "Questions for you (0)" })).toBeVisible();
  try {
    expect(listApplicantAnswers()).toEqual(expect.arrayContaining([expect.objectContaining({ question, answer: "Yes" })]));
    expect(listApplyQueue({ platform, state: "queued" })).toMatchObject([{ gigKey: "braintrust:e2e-2" }]);
  } finally {
    closeDb();
  }
});
