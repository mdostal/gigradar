import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

test("shows a recommendation per queued application and saves an isolated override", async ({ page }) => {
  await page.goto("/apply");
  const letters = page.getByRole("region", { name: "Cover letters" });
  const first = letters.getByRole("listitem").filter({ hasText: "Acme Robotics" });
  const second = letters.getByRole("listitem").filter({
    has: letters.getByRole("heading", { name: "Fractional CTO at Northwind · Northwind Labs · direct", exact: true }),
  });

  await expect(first.getByText("The upload is optional on this high-volume channel.")).toBeVisible();
  await expect(second.getByText("The posting is for a senior role.")).toBeVisible();
  await expect(second.getByRole("button", { name: "Draft cover letter" })).toBeVisible();

  await first.getByText("Change cover letter settings").click();
  await first.getByLabel("Your choice").selectOption("short note");
  await first.getByLabel("Recipient name").fill("Dana");
  await first.getByRole("button", { name: "Save settings" }).click();
  await expect(first.getByRole("button", { name: "Draft short note" })).toBeVisible();

  await page.reload();
  await expect(first.getByRole("button", { name: "Draft short note" })).toBeVisible();
  await expect(second.getByRole("button", { name: "Draft cover letter" })).toBeVisible();
});
