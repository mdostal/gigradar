import { expect, test, type Page } from "@playwright/test";
import { appHtml, type AppName } from "../../src/mcp/apps/html";

// Use the shipped styles and renderers with a local host that only delivers data.
async function render(page: Page, name: AppName, payload: unknown) {
  const host = `<script>
    globalThis.McpExtApps = { App: class {
      connect() { this.ontoolresult({ structuredContent: ${JSON.stringify(payload)} }); return Promise.resolve(); }
      getHostContext() { return null; }
    } };
  </script>`;
  await page.setContent(appHtml(name).replace(/<script>[\s\S]*?<\/script>/, () => host));
  await expect(page.locator(".banner-error")).toHaveCount(0);
}

test("long levels wrap and shortlist checkboxes retain a 24px target", async ({ page }) => {
  const label = "FractionalLeadership".repeat(4);
  await render(page, "shortlist", {
    view: "all", groups: [], rankBuckets: [], levels: [{ id: "first", label }],
    glance: { tierCounts: { green: 1, yellow: 0, red: 0 }, newCount: 1, openIssues: 0 },
    rows: [{ key: "example:1", title: "Example role", status: "new", tier: "green",
      levelId: "first", levelLabel: label, levelIndex: 0 }],
  });
  await expect(page.locator(".lvl-pill")).toHaveText(label);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const boxes = page.getByRole("checkbox");
    await expect(boxes).toHaveCount(width === 390 ? 1 : 2);
    for (const box of await boxes.all()) {
      const rect = await box.boundingBox();
      expect(rect?.width).toBeGreaterThanOrEqual(24);
      expect(rect?.height).toBeGreaterThanOrEqual(24);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test("mobile board fixes share their board's card", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await render(page, "boards", {
    boards: [{ platformId: "example", label: "Example", light: "partial",
      cause: "Sign in to continue", fix: "open-in-t3-tab", sourceIds: ["example"] }],
  });
  const board = await page.locator(".lights-table tr[data-light]").boundingBox();
  const fix = page.locator(".lights-fix");
  await expect(fix).toContainText("Sign in to continue");
  expect((await fix.boundingBox())!.y).toBeCloseTo(board!.y + board!.height);
  expect((await fix.getByRole("button").boundingBox())!.height).toBeGreaterThanOrEqual(44);
});
