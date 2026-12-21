import { expect, test } from "@playwright/test";

test.use({ headless: true, launchOptions: { args: ["--disable-gpu"] } });

test("filter a portal thread and save a reply for owner review", async ({ page }) => {
  await page.goto("/inbox");
  const main = page.getByRole("main").filter({ hasText: "Highest priority first" }).last();
  await main.getByRole("link", { name: "Email", exact: true }).click();
  await expect(main.getByText(/No matches/)).toBeVisible();
  await main.getByRole("link", { name: "braintrust", exact: true }).click();
  await expect(main.getByText("Unanswered over 24h")).toBeVisible();
  await expect(main.getByText("Health · ok")).toBeVisible();
  await expect(main.getByRole("link", { name: "Alex Example" })).toHaveAttribute("href", /inbox\/people\/\d+/);
  await expect(main.getByRole("link", { name: /Pipeline ·/ })).toHaveAttribute("href", /#application-braintrust%3Ae2e-5/);
  await expect(main.getByRole("link", { name: /Umbrella/ })).toHaveAttribute("href", "/gigs/braintrust%3Ae2e-5/interview");
  await expect(main.getByText("Open thread")).toHaveAttribute("href", "https://usebraintrust.com/messages/1");
  await main.getByText("Draft reply").click();
  await main.getByLabel("Reply text").fill("Tuesday works.");
  await main.getByText("Save for review").click();
  await expect(page.getByLabel("Draft reply")).toHaveValue("Tuesday works.");
  await expect(page.getByText(/Approve, copy and open/)).toBeVisible();
});
