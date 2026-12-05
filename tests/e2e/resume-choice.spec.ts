import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

test("resume rules and draft overrides survive a reload", async ({ page }) => {
  await page.goto("/config/profile");
  const rules = page.getByRole("group", { name: "Resume rules" });
  await rules.getByLabel("Default resume").selectOption({ label: "Leadership" });
  await rules.getByRole("button", { name: "Add rule" }).click();
  await rules.getByLabel("Title pattern").fill("Fractional CTO");
  await rules.getByRole("combobox", { name: "Resume", exact: true }).selectOption({ label: "AI Engineering" });
  await page.getByRole("button", { name: "Save config" }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  await page.reload();
  await expect(rules.getByLabel("Title pattern")).toHaveValue("Fractional CTO");

  await page.goto("/drafts");
  await expect(page.getByText("Chosen resume · AI Engineering")).toBeVisible();
  await expect(page.getByText("Draft resume · Leadership")).toBeVisible();
  await expect(page.getByText(/the title matched/)).toBeVisible();

  const override = page.getByRole("combobox", { name: "Resume override" });
  await override.selectOption({ label: "Leadership" });
  await expect(page.getByText("Chosen resume · Leadership")).toBeVisible();
  await page.reload();
  await expect(override).toHaveValue("e2e-resume-0");
  await override.selectOption({ label: "Use resume rules" });
  await expect(page.getByRole("button", { name: "Regenerate with chosen resume" })).toBeVisible();
});
