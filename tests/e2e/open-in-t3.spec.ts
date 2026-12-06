import { expect, test } from "@playwright/test";

// PANT-1559: the contextual hover-chat panel was dropped in favour of T3
// Code threads. A giglist row now carries an "Open in T3" prompt link that
// opens a prefilled draft about that gig. The link only opens a draft; T3
// never sends it on its own.
test("a giglist row links to a T3 prompt draft about that gig", async ({ page }) => {
  await page.goto("/gigs");

  const row = page.locator("tr", { has: page.getByRole("link", { name: "Fractional CTO at Acme" }) });
  await row.hover();
  const link = row.getByRole("link", { name: "Open Fractional CTO at Acme in T3" });
  const href = await link.getAttribute("href");
  expect(href).not.toBeNull();

  const url = new URL(href!);
  expect(url.origin + url.pathname).toBe("https://app.t3.codes/new");
  expect(url.searchParams.get("repo")).toBe("mdostal/gigradar");
  expect(url.searchParams.get("prompt")).toContain("get_gig");
  expect(url.searchParams.get("prompt")).toContain("Fractional CTO at Acme");
});
