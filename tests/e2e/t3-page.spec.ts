import { expect, test } from "@playwright/test";

test.use({ viewport: { width: 720, height: 800 }, launchOptions: { args: ["--disable-gpu"] } });

test("T3 workspace stays in one 720px tab through draft approval", async ({ page }) => {
  await page.goto("/?embed=janus&t3=1");
  const nav = page.getByRole("navigation", { name: "GigRadar" });
  for (const [label, heading] of [
    ["Today", "Today"], ["Queue", "Queue by platform"], ["Pipeline", "Pipeline"],
    ["Issues", "Needs you"], ["Drafts", "Drafts"],
  ] as const) {
    await nav.getByRole("link", { name: label }).click();
    await expect(page.getByRole("heading", { name: heading, exact: true }).first()).toBeVisible();
    if (label === "Issues") await expect(page).toHaveURL(/#needs-you$/);
    await expect(nav).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), label).toBeLessThanOrEqual(720);
  }
  const letter = page.getByRole("textbox", { name: "Cover letter", exact: true }).first();
  // A pasted non-breaking space is normalized on save; Approve must unlock without a reload.
  await letter.fill("Edited\u00a0fixture letter");
  const approve = page.getByRole("button", { name: "Approve", exact: true }).first();
  await expect(approve).toBeDisabled();
  await page.getByRole("button", { name: "Save edits" }).first().click();
  await expect(approve).toBeEnabled();
  await expect(letter).toHaveValue("Edited fixture letter");
  await page.reload();
  await expect(letter).toHaveValue("Edited fixture letter");
  await approve.click();
  await expect(page.getByText(/Acme — approved/)).toBeVisible();
  await nav.getByRole("link", { name: "Today" }).click();
  await expect(page.locator("#approved-drafts")).toContainText("Edited fixture letter");
  expect(page.context().pages()).toHaveLength(1);
});

test("T3 workspace survives full loads and has no open-in-browser exits", async ({ page }) => {
  await page.goto("/?embed=janus&t3=1");
  const nav = page.getByRole("navigation", { name: "GigRadar" });
  await expect(nav).toBeVisible();
  await expect(page.locator('a[href^="https://app.t3.codes/"]')).toHaveCount(0);
  await expect(page.locator("#approved-drafts").getByRole("link", { name: "Drafts" })).toBeVisible();
  await page.locator('a[href="/settings"]').first().click();
  await expect(page).toHaveURL(/\/settings/);
  await expect(nav).toBeVisible();
  await page.goto("/applied");
  await expect(nav).toBeVisible();
  await page.reload();
  await expect(nav).toBeVisible();
  await nav.getByRole("link", { name: "Queue" }).click();
  await expect(page.getByRole("heading", { name: "Queue by platform", exact: true }).first()).toBeVisible();
});
