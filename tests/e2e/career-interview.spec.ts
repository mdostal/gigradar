import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

// PANT-2179: the adaptive career interview at /profile/interview, on the
// seeded DB's empty career graph (global-setup.ts seeds none). An
// early-career owner names what their first answer was about, confirms the
// staged node, keeps going past the last chapter and wraps up. A second
// interview then asks about that course, which shows it reached the graph,
// and a pasted voice transcript ends it with a spoken "wrap up".

const COURSE = "Data Structures (CS 201)";

test("an early-career interview on an empty graph saves a confirmed answer and wraps up after the last chapter", async ({ page }) => {
  await page.goto("/profile/interview");
  await page.getByLabel("Depth").selectOption("early_career");
  await page.getByRole("button", { name: "Start interview" }).click();

  await expect(page.getByText("Interview depth: early career, as you chose.")).toBeVisible();
  await expect(page.getByText(/^Chapter 1 of \d+: Coursework/)).toBeVisible();
  // The opening question has no node yet: the page asks what the answer is about, the chapter's kind preselected.
  await expect(page.getByText("What was this about?", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Kind")).toHaveValue("coursework");

  await page.getByLabel("Name").fill(COURSE);
  await page.getByLabel("Your answer").fill("In Data Structures I built a hash map from scratch in C. It passed every grading test.");
  await page.getByRole("button", { name: "Send" }).click();

  const proposal = page.getByRole("checkbox", { name: `add coursework ${COURSE}` });
  await expect(proposal).toBeVisible();
  await expect(proposal).toBeChecked();
  await page.getByRole("button", { name: "Confirm selected" }).click();
  await expect(page.getByText("Saved 1 to your graph, discarded 0.")).toBeVisible();
  await expect(proposal).toHaveCount(0);

  // Keep going until every chapter is spent; past the last one, Keep going still answers.
  const keepGoing = page.getByRole("button", { name: "Keep going" });
  const noMore = page.getByText("No more questions. Wrap up to finish.");
  for (let i = 0; i < 40 && !(await noMore.isVisible()); i++) {
    await keepGoing.click();
    await expect(keepGoing).toBeEnabled();
  }
  await expect(noMore).toBeVisible();
  await keepGoing.click();
  await expect(page.getByText("Nothing left to ask. Wrap up, or pick a next topic.")).toBeVisible();

  await page.getByRole("button", { name: "Wrap up" }).click();
  await expect(page.getByText("This interview is finished.")).toBeVisible();
  await expect(page.getByText(/has no question waiting/)).toHaveCount(0);

  // A new interview finds the course in the graph and asks about it; a pasted voice memo with a spoken wrap-up ends it.
  await page.reload();
  await page.getByLabel("Depth").selectOption("early_career");
  await page.getByRole("button", { name: "Start interview" }).click();
  await expect(page.getByText(new RegExp(`Where have you actually used ${COURSE.replace(/[()]/g, "\\$&")}`))).toBeVisible();
  await page.getByLabel("This is a voice transcript").check();
  await page.getByLabel("Your answer").fill("Um, I used it in my capstone, uh, for the route cache. OK, let's wrap up.");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("This interview is finished.")).toBeVisible();
});
