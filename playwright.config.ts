// deep-dive-audit-and-testing-framework epic, playwright-e2e-scaffold-and-ci
// story. Real, committed E2E coverage -- the deep-dive audit found zero
// Playwright specs existed anywhere in this repo, and zero CI workflow
// gated a PR on anything at all (only the tag-triggered release pipeline).
//
// Build once before running Playwright. Start the same production artifact
// that passed the build step. XDG_DATA_HOME/GIGRADAR_DB_PATH point
// at an isolated temp dir seeded by tests/e2e/fixtures/seed.ts, same
// "never touch the real data dir" discipline vitest.setup.ts already
// established for the unit suite -- see that file's own header comment for
// the full "why XDG_DATA_HOME not GIGRADAR_DB_PATH" reasoning, which
// applies identically here.
import { defineConfig, devices } from "@playwright/test";
import { E2E_DATA_DIR, E2E_DB_PATH, E2E_NAMES_DIR } from "./tests/e2e/env";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false, // all specs share one seeded server/DB -- see global-setup.ts
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  globalSetup: "./tests/e2e/global-setup.ts",
  use: {
    baseURL: "http://127.0.0.1:3100",
    trace: "on-first-retry",
    launchOptions: { args: ["--disable-gpu"] },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "node --experimental-sqlite --require ./tests/sqlite.cjs server/start.mjs start --port 3100",
    url: "http://127.0.0.1:3100",
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      XDG_DATA_HOME: E2E_DATA_DIR,
      GIGRADAR_DB_PATH: E2E_DB_PATH,
      // Its own name registry, no shared front door and no old-port redirect:
      // a test run must not touch the apps running on this computer.
      LOCAL_NAMES_DIR: E2E_NAMES_DIR,
      GIGRADAR_FRONT_DOOR: "off",
      GIGRADAR_OLD_ADDRESS: "off",
    },
  },
});
