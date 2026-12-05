import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

test("metrics shows recorded movement, a small sample, and local feedback reasons", async ({ page }) => {
  const { closeDb, importApplications, setOutcome } = await import("../../src/lib/store");
  const [application] = importApplications([{
    url: "https://jobs.lever.co/example/analytics-fixture",
    title: "Senior Analytics Engineer",
    channel: "manual",
    resumeUsed: "analytics.pdf",
    coverLetterUsed: "analytics-letter-v1",
    answerSetUsed: "engineering-v2",
    stageAt: new Date(Date.now() - 12 * 60 * 60_000).toISOString(),
    submittedAt: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
    stage: "interview",
  }]);
  if (!application) throw new Error("Failed to seed analytics application");
  setOutcome(application.gigKey, "rejected", "The salary was above our budget.");
  closeDb();

  await page.goto("/metrics");
  await expect(page.getByRole("heading", { name: "Weekly summary" })).toBeVisible();
  await expect(page.getByText("Compensation (1)", { exact: true })).toBeVisible();
  const analytics = page.getByRole("region", { name: "Application performance" });
  const row = analytics.getByRole("row", { name: /Lever/ });
  await expect(row.getByText("Small sample")).toBeVisible();
  await expect(row.getByText("100% (1/1)", { exact: true })).toHaveCount(3);
  await expect(row.getByText("12.0 h (n=1)", { exact: true })).toBeVisible();
  await analytics.getByLabel("Group applications by").selectOption("resume");
  await expect(analytics.getByRole("rowheader", { name: "analytics.pdf" })).toBeVisible();
  await analytics.getByLabel("Group applications by").selectOption("coverLetter");
  await expect(analytics.getByRole("rowheader", { name: "With cover letter" })).toBeVisible();
  await analytics.getByLabel("Group applications by").selectOption("answerSet");
  await expect(analytics.getByRole("rowheader", { name: "engineering-v2" })).toBeVisible();
});

test("positioning ranks replies and recurring questions with the applications behind them", async ({ page }) => {
  const { closeDb, dismissNeedsAnswer, importApplications, raiseNeedsAnswer, resolveNeedsAnswer, setApplicationStage } = await import("../../src/lib/store");
  const submittedAt = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const titles = ["Chief Technology Officer", "Senior Engineer", "Solutions Architect", "Product Manager"];
  const applications = importApplications(titles.map((title, index) => ({
    url: `https://example.com/positioning/${index}`,
    title,
    channel: "manual",
    submittedAt,
    stage: index === 0 ? "interview" : index === 1 ? "rejected" : "applied",
    stageAt: new Date(Date.parse(submittedAt) + 86_400_000).toISOString(),
  })));
  // Preserve the interview milestone without leaving an active conversation
  // in the database shared with pipeline.spec.ts.
  setApplicationStage(applications[0]!.gigKey, "withdrawn", { source: "import" });

  // Two distinct postings count even if a second platform records the same prompt.
  const prompt = "Do you hold a professional licence?";
  const questionIds = new Set<number>();
  const raise = (question: string, index: number, platform = "lever") => {
    const { item } = raiseNeedsAnswer({ question, kind: "text", gigKey: applications[index]!.gigKey, platform });
    questionIds.add(item.id);
    return item;
  };
  const licence = raise(prompt, 0);
  raise(prompt, 0, "ashby");
  raise(prompt, 1);
  raise(prompt, 2);
  for (const question of [
    "How many years of SQL experience do you have?", "Can you relocate?",
    "Are you authorized to work here?", "Can you travel?", "When can you start?",
  ]) {
    raise(question, 0);
    raise(question, 1);
  }
  raise("May we contact a reference?", 0);
  // Closed questions remain in blocker history and stay out of the Apply inbox.
  resolveNeedsAnswer(licence.id, { answerTopic: "licence" });
  questionIds.delete(licence.id);
  for (const id of questionIds) dismissNeedsAnswer(id);
  closeDb();

  await page.goto("/metrics");
  const panel = page.getByRole("region", { name: "Application positioning" });
  const [families, blockers] = [panel.locator(":scope > ol").first(), panel.locator(":scope > ol").last()];
  const leaders = families.locator(":scope > li");
  await expect(leaders).toHaveCount(3);
  await expect(leaders.first()).toContainText("100%");
  await expect(families).toContainText("Executive leadership");
  await expect(families).toContainText("Engineering");
  const executiveFamily = leaders.filter({ hasText: "Executive leadership" });
  await executiveFamily.locator("summary").click();
  await expect(executiveFamily.getByRole("link", { name: "Chief Technology Officer" })).toBeVisible();
  const executiveInterviews = panel.getByRole("table", { name: "By seniority" })
    .getByRole("row", { name: /Executive/ }).getByRole("cell").last();
  await expect(executiveInterviews).toHaveText(/^1 /);
  await expect(panel.getByRole("table", { name: "By role family" })).toBeVisible();
  await expect(panel.getByRole("table", { name: "By pay band" })).toBeVisible();

  const blockerRows = blockers.locator(":scope > li");
  await expect(blockerRows).toHaveCount(5);
  await expect(blockerRows.first()).toContainText(prompt);
  await expect(blockerRows.first()).toContainText("Check which credential");
  await blockerRows.first().getByText("3 applications", { exact: true }).click();
  await expect(blockerRows.first().getByRole("link")).toHaveCount(3);
  await expect(panel.getByText("May we contact a reference?")).toHaveCount(0);

  await page.getByRole("tab", { name: "Last 7 days" }).click();
  await expect(executiveInterviews.filter({ hasText: /^1 / })).toHaveCount(0);
  await expect(panel.getByText(prompt)).toBeVisible();
});

test("every current outcome links to the matching rows in a 30-application audit", async ({ page }) => {
  const { closeDb, importApplications, recordApplication, ensureGig, setApplicationStage } = await import("../../src/lib/store");
  const outcomes = [
    ["applied", "Applied"], ["viewed", "Viewed"], ["assessment", "Assessment"], ["screen", "Recruiter screen"],
    ["interview", "Interviewing"], ["offer", "Offer"], ["rejected", "Rejected"], ["withdrawn", "Withdrawn"],
    ["expired", "Posting closed"], ["ghosted", "No recent reply"],
  ] as const;
  const submittedAt = "2026-01-15T12:00:00.000Z";
  const fixtures = importApplications(outcomes.flatMap(([stage]) => [1, 2, 3].map((index) => ({
    url: `https://example.test/audit/${stage}/${index}`, title: `Funnel audit ${stage} ${index}`,
    channel: "manual", submittedAt, stage, stageAt: "2026-01-16T12:00:00.000Z",
  }))));
  const undated = ensureGig({
    sourceId: "audit", externalId: "undated", title: "Undated board import", url: "https://example.test/audit/undated",
  });
  recordApplication({
    gigKey: undated.key, channel: "tracker:audit", resumeUsed: null, answersUsed: null,
    confirmation: null, dateKnown: false,
  });
  closeDb();

  try {
    await page.goto("/metrics");
    await page.getByRole("tab", { name: "All time" }).click();
    const list = page.locator("#outcome-applications");
    const rows = list.locator("ul > li");
    for (const [stage, label] of outcomes) {
      const tile = page.getByRole("link", { name: new RegExp(`^\\d+ ${label}( |$)`) });
      const count = Number((await tile.innerText()).trim().split(/\s+/)[0]);
      await tile.click();
      await expect(rows).toHaveCount(count);
      await expect(rows.filter({ hasText: "Funnel audit" })).toHaveCount(3);
      for (const index of [1, 2, 3]) {
        await expect(rows.filter({ hasText: `Funnel audit ${stage} ${index}` })).toHaveCount(1);
      }
    }
    await page.getByRole("link", { name: /with submission date unknown/ }).click();
    await expect(list.getByText(/Undated board import · Submission date unknown/)).toBeVisible();
    await page.getByRole("tab", { name: "Last 30 days" }).click();
    await page.getByRole("link", { name: /^\d+ Applications$/ }).click();
    await expect(list.getByText(/Undated board import/)).toHaveCount(0);
  } finally {
    // The shared suite starts its pipeline scenario with no active conversations.
    for (const app of fixtures) {
      if (app.stage === "assessment" || app.stage === "screen" || app.stage === "interview" || app.stage === "offer") {
        setApplicationStage(app.gigKey, "withdrawn", { source: "import" });
      }
    }
    closeDb();
  }
});
