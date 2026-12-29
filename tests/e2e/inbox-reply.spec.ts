import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

test("only the owner click copies the reviewed reply and opens the exact thread", async ({ context, page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:3100" });
  const requests: string[] = [];
  await context.route("https://www.linkedin.com/**", route => {
    requests.push(route.request().method() + " " + route.request().url());
    return route.fulfill({ contentType: "text/html", body: "Fixture thread" });
  });
  await page.goto("/inbox-replies/" + process.env.E2E_INBOX_ID);
  await expect(page.getByLabel("Draft reply")).toHaveValue("Thanks for the invitation.");
  expect(requests).toEqual([]);
  const popup = context.waitForEvent("page");
  await page.getByRole("link", { name: /Approve, copy and open thread/ }).click();
  const thread = await popup;
  await expect(thread.getByText("Fixture thread")).toBeVisible();
  await thread.close();
  await page.bringToFront();
  await expect(page.getByText("Draft copied. Nothing sent.")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Thanks for the invitation.");
  expect(requests).toEqual(["GET https://www.linkedin.com/messaging/thread/fixture"]);
});
