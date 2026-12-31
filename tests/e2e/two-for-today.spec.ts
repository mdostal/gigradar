import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

// PANT-4817: the whole way through the screen, from the first settings to the
// welcome and what another agent is given. All names are invented.

const DAY_MS = 86_400_000;

test("two for today: set up, pick, approve, send, answer, and see what another agent was given", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { closeDb, upsertPerson } = await import("../../src/lib/store");
  const { recordEvents } = await import("../../src/lib/store/two-today");
  upsertPerson({ name: "Ada Example", role: "CTO", company: { name: "Contoso Pay" }, handles: [
    { channel: "linkedin", handle: "https://www.linkedin.com/in/ada-example" }, { channel: "email", handle: "ada@example.test" },
  ] });
  upsertPerson({ name: "Ben Sample", role: "VP Engineering", company: { name: "Contoso Pay" }, handles: [
    { channel: "linkedin", handle: "https://www.linkedin.com/in/ben-sample" }, { channel: "email", handle: "ben@example.test" },
  ] });
  recordEvents([{
    company: "Contoso Pay", kind: "launch", headline: "Contoso Pay launches a new checkout", quote: "<b>A new checkout</b> for payments in ten countries.",
    sourceUrl: "https://news.example/contoso", sourceName: "Example News", occurredOn: new Date(Date.now() - DAY_MS).toISOString().slice(0, 10), provider: "fixture",
  }]);
  const { recordCompanyMap } = await import("../../src/lib/two-today/company-map");
  const { twoTodayContext } = await import("../../src/lib/two-today/context");
  recordCompanyMap({ company: "Contoso Pay", source: "DealFrame", byHand: true, asOf: "2026-01-02", mapUrl: "https://app.dealframe.ai/relationships/contoso", leftOut: 0, people: [
    { name: "Eve Leader", role: "CEO", leads: true, decides: true },
    { name: "Ada Example", profileUrl: "https://www.linkedin.com/in/ada-example", reportsTo: "Eve Leader", ownsProblem: true, knownThrough: "Kim Friend" },
    { name: "Ben Sample", profileUrl: "https://www.linkedin.com/in/ben-sample", reportsTo: "Ada Example", reportsToGuessed: true },
  ] }, twoTodayContext());
  closeDb();

  await page.goto("/two");
  await expect(page.getByText("First say what you can help with")).toBeVisible();
  const offer = page.locator("#settings").getByRole("group", { name: "Add one" }).first();
  await offer.getByLabel("Name").fill("Payment systems");
  await offer.getByLabel("Words that show a company has this problem").fill("payments, checkout");
  await offer.getByLabel("I could help with…").fill("moving a payment system without downtime");
  await offer.getByLabel("Roles that own this problem, best first").fill("CTO, VP Engineering");
  const agent = page.locator("#settings").getByRole("group", { name: "Add one" }).last();
  await agent.getByLabel("Name").fill("Dev Tool");
  await agent.getByLabel("What it sells").fill("A tool for developers");
  await agent.getByLabel("Roles it is for").fill("VP Engineering");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByRole("status")).toBeVisible();

  await page.getByRole("button", { name: "Pick today’s two" }).click();
  const card = page.getByRole("article", { name: "Ada Example" });
  await expect(card).toContainText("Contoso Pay launches a new checkout");
  const chart = card.getByRole("region", { name: "Who is who at Contoso Pay" });
  await expect(chart.getByRole("link", { name: "Open the map of Contoso Pay in DealFrame" })).toHaveAttribute("href", "https://app.dealframe.ai/relationships/contoso");
  const underEve = chart.getByRole("list", { name: "Report to Eve Leader", exact: true });
  await expect(underEve).toContainText("Contact first");
  await expect(underEve).toContainText("Known through Kim Friend");
  await expect(underEve.getByRole("list", { name: "Report to Ada Example", exact: true })).toContainText("Guessed line");
  // Outside text stays text.
  await expect(card.getByText("<b>A new checkout</b>")).toBeVisible();
  await expect(card.getByRole("link", { name: "Example News" })).toHaveAttribute("href", "https://news.example/contoso");
  await expect(card).toContainText("Second option: Ben Sample");
  await expect(page.getByRole("button", { name: "I sent it" })).toHaveCount(0);

  await page.goto("/");
  await expect(page.locator("section#two-for-today")).toContainText("Ada Example");
  await page.locator("section#two-for-today").getByRole("link", { name: /Ada Example/ }).click();

  const text = "Hi Ada, I saw the new checkout. I would like to connect.";
  await card.getByLabel("Note with the connection request").fill(text);
  await card.getByRole("button", { name: "Approve this text" }).click();
  await card.getByRole("button", { name: "Copy the text" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  await card.getByRole("button", { name: "I sent it" }).click();

  const waiting = page.getByRole("region", { name: "Waiting" });
  await waiting.getByText("Ada Example").click();
  await waiting.getByRole("button", { name: "They accepted" }).click();
  await expect(waiting).toContainText("The welcome draft comes");
  await waiting.getByRole("button", { name: "They wrote" }).click();
  const next = page.getByRole("article", { name: "Ada Example" });
  await expect(next).toContainText("They wrote. Answer that; no other message is planned.");
  await expect(next.getByRole("list", { name: "The whole conversation" })).toContainText(text);
  await next.getByRole("button", { name: "I answered them" }).click();
  await expect(waiting).toContainText("You answered.");

  // Ada is in an open conversation, so only Ben is a candidate. The agent asks, and Ben is taken.
  const forAgent = page.locator("details").filter({ hasText: /^People for Dev Tool/ });
  await forAgent.getByText(/^People for Dev Tool/).click();
  await expect(forAgent.getByRole("list", { name: "Next for Dev Tool" })).toContainText("Ben Sample");
  await expect(forAgent).not.toContainText("Ada Example");
  await expect(forAgent).not.toContainText("ben@example.test");
  const { giveContacts } = await import("../../src/lib/two-today/door");
  giveContacts("dev-tool", twoTodayContext());
  closeDb();
  await page.reload();
  await page.getByText("People for Dev Tool: 1 given").click();
  await expect(forAgent.getByRole("list", { name: "Given to Dev Tool" })).toContainText("Ben Sample");
  await forAgent.getByRole("button", { name: "Take back Ben Sample from Dev Tool" }).click();
  await expect(page.getByText("People for Dev Tool: 0 given")).toBeVisible();
});
