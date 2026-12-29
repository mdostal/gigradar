import { expect, test } from "@playwright/test";

test.use({ launchOptions: { args: ["--disable-gpu"] } });

// PANT-1559: "/" is the local fallback page. Settings and session
// issues also have direct routes. Everything else (lists, filters, criteria, draft review)
// is driven from T3 over MCP. This spec runs against the production build
// with no network beyond localhost, which is the page's whole job.

test("the fallback page shows every kept section and no removed route still answers", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  for (const id of ["needs-you", "settings", "approved-drafts", "gigs"]) {
    await expect(page.locator(`section#${id}`)).toBeVisible();
  }
  // Automation: the auto-fire rules with the kill switch, collapsed under a one-line summary.
  const safetySummary = page.locator("#sending-safety-controls > summary");
  await expect(safetySummary).toContainText(/kill switch off/);
  await safetySummary.click();
  await expect(page.getByLabel(/^Kill switch/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Save config" })).toBeVisible();
  // The apply profile has no MCP editor, so its form stays here with Automation.
  await expect(page.locator("section#settings").getByLabel("Email", { exact: true })).toHaveValue("e2e-test@example.test");

  // Sources, logins, the LLM key and Gmail live on Settings.
  await page.goto("/settings");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  for (const id of ["connections", "mail"]) {
    await expect(page.locator(`section#${id}`)).toBeVisible();
  }

  for (const removed of ["/gigs", "/today", "/metrics", "/drafts", "/setup", "/config", "/config/profile", "/g1/today"]) {
    const response = await page.request.get(removed);
    expect(response.status(), removed).toBe(404);
  }
});

test("expired and expiring sessions offer guided capture on the dashboard and issues page", async ({ page }) => {
  const { recordSessionHealth } = await import("../../src/lib/store/session-health");
  const { closeDb } = await import("../../src/lib/store/db");
  recordSessionHealth("contra", "portunus", "expired");
  recordSessionHealth("btg", "portunus", "expiring");
  closeDb();
  try {
    for (const route of ["/issues#session-contra", "/"]) {
      await page.goto(route);
      for (const [id, status] of [["contra", "expired"], ["btg", "expiring"]]) {
        const row = page.locator(`#session-${id}`);
        await expect(row).toContainText(`Session ${status}`);
        await expect(row.getByRole("button", { name: `Capture login for ${id}` })).toBeVisible();
      }
    }
  } finally {
    recordSessionHealth("contra", "portunus", "live");
    recordSessionHealth("btg", "portunus", "live");
    closeDb();
  }
});

test("the fallback page loads with every request off this machine refused", async ({ page }) => {
  const offMachine: string[] = [];
  await page.route("**/*", (route) => {
    const { hostname } = new URL(route.request().url());
    if (hostname === "127.0.0.1" || hostname === "localhost") return route.continue();
    offMachine.push(route.request().url());
    return route.abort();
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto("/", { waitUntil: "networkidle" });

  await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
  await page.locator("#sending-safety-controls > summary").click();
  await expect(page.getByLabel(/^Kill switch/)).toBeVisible();
  expect(offMachine).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("the read-only gig list links each seeded gig to its listing and to a T3 prompt draft", async ({ page }) => {
  await page.goto("/");

  const gigs = page.locator("section#gigs");
  const row = gigs.getByRole("listitem").filter({ hasText: "Fractional CTO at Northwind" });
  await expect(row.getByText("Northwind Labs")).toBeVisible();
  await expect(row.getByText("⚠ Pay unit-corrected")).toBeVisible();
  await expect(row.getByRole("link", { name: "Fractional CTO at Northwind", exact: true })).toHaveAttribute("href", "https://example.test/e2e-2");
  // Read-only: no status control, no bulk action, nothing to submit from the list.
  await expect(gigs.getByRole("button")).toHaveCount(0);
  await expect(gigs.getByRole("combobox")).toHaveCount(0);

  const href = await row.getByRole("link", { name: "Open Fractional CTO at Northwind in T3" }).getAttribute("href");
  const url = new URL(href!);
  expect(url.origin + url.pathname).toBe("https://app.t3.codes/new");
  expect(url.searchParams.get("repo")).toBe("mdostal/gigradar");
  expect(url.searchParams.get("prompt")).toContain("get_gig");
  expect(url.searchParams.get("prompt")).toContain("Fractional CTO at Northwind");
});

test("an approved draft is shown copy-ready and Mark submitted records the application", async ({ page }) => {
  const { closeDb, getDraft, getGig, saveDraft, setDraftStatus } = await import("../../src/lib/store");
  const key = "braintrust:e2e-4";
  saveDraft(key, { coverText: "Approved fixture cover letter", answers: {} });
  setDraftStatus(key, "approved");
  closeDb();

  await page.goto("/");
  const drafts = page.locator("section#approved-drafts");
  const card = drafts.getByRole("article").filter({ hasText: "Fractional CTO at Globex" });
  await expect(card.getByText("Approved fixture cover letter")).toBeVisible();
  const href = await card.getByRole("link", { name: "Open Fractional CTO at Globex in T3" }).getAttribute("href");
  expect(new URL(href!).searchParams.get("prompt")).toContain("get_draft");

  await card.getByRole("button", { name: "Mark submitted" }).click();
  await expect(drafts.getByRole("article").filter({ hasText: "Fractional CTO at Globex" })).toHaveCount(0);

  expect(getDraft(key)?.status).toBe("submitted");
  expect(getGig(key)?.status).toBe("applied");
  closeDb();
});

test("the kill switch saves from the fallback page, survives a reload, and leaves the rest of the config alone", async ({ page }) => {
  const { readRawConfig } = await import("../../src/lib/config/save");
  const before = readRawConfig() as { profile: unknown; groups: unknown; applyProfile: unknown };

  await page.goto("/#settings");
  const killSwitch = page.getByLabel(/^Kill switch/);
  await expect(killSwitch).not.toBeChecked();
  await killSwitch.check();
  await page.getByRole("button", { name: "Save config" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

  await page.reload();
  await expect(page.getByLabel(/^Kill switch/)).toBeChecked();

  // The form still carries the fields whose editors moved to T3, so a save here must not drop them.
  const after = readRawConfig() as { profile: unknown; groups: unknown; applyProfile: unknown; autoFire?: { killSwitch?: boolean } };
  expect(after.autoFire?.killSwitch).toBe(true);
  expect(after.profile).toEqual(before.profile);
  // Saving writes each group's defaults out explicitly; what was there must still be there.
  expect(after.groups).toMatchObject(before.groups as object[]);
  expect(after.applyProfile).toEqual(before.applyProfile);

  // Put it back: later specs share this server and config.
  await page.getByLabel(/^Kill switch/).uncheck();
  await page.getByRole("button", { name: "Save config" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
});
