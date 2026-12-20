// record_application is never refused because config.json cannot be read
// (#501, CLAUDE.md): the owner's zone falls back to UTC and the application
// is recorded. Every company, id and URL is invented.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { getConfigPath } from "../../lib/config/load.js";
import { listApplications } from "../../lib/store/index.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

function breakConfig() {
  const configPath = getConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, "{ not json", { mode: 0o600 });
}

const base = {
  atsUrl: "https://boards.greenhouse.io/northwind/jobs/4019876",
  title: "Fractional CTO",
  company: "Northwind Robotics",
  channel: "greenhouse",
  resumeUsed: null,
  answersUsed: null,
  confirmation: null,
};

describe("record_application with an unreadable config.json", () => {
  it("records an instant", async () => {
    breakConfig();
    const recorded = parseJsonResult(await callTool("record_application", { ...base, submittedAt: "2026-12-10T15:00:00.000Z" }));
    expect(recorded).toMatchObject({ submittedAt: "2026-12-10T15:00:00.000Z", submittedPrecision: "instant" });
    expect(listApplications()).toHaveLength(1);
  });

  it("records a date-only day in UTC", async () => {
    breakConfig();
    const recorded = parseJsonResult(await callTool("record_application", { ...base, submittedAt: "2026-12-10" }));
    expect(recorded).toMatchObject({ submittedAt: "2026-12-10T00:00:00.000Z", submittedPrecision: "day" });
  });
});
