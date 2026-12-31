import { describe, expect, it, vi } from "vitest";
import { connectedClient, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

vi.mock("../../lib/notify/desktop.js", () => ({ notifyDesktop: vi.fn(), sendDesktopNotification: vi.fn() }));

useIsolatedGigradarHome();

const json = (result: unknown) => JSON.parse((result as { content: { text: string }[] }).content[0]!.text);

describe("urgent alert tools", () => {
  it("log an unconfirmed and a confirmed account problem, a blocked run and its clearing; never show the token", async () => {
    writeHandEditedConfig(validConfigDoc({
      accounts: [{ id: "board-1", platform: "exampleboard", label: "Example Board" }],
      urgentAlerts: { enabled: true, send: { url: "https://cardea.example/alerts", token: "env:URGENT_ALERT_TOKEN" } },
    }));
    const { client, close } = await connectedClient();
    try {
      const call = async (name: string, args: Record<string, unknown> = {}) => json(await client.callTool({ name, arguments: args }));
      expect((await call("report_account_problem", { accountId: "board-1", problem: "security", confirmedOnSite: false })).decision).toMatchObject({ status: "skipped" });
      expect((await call("report_account_problem", { accountId: "board-1", problem: "security", confirmedOnSite: true })).decision).toMatchObject({ status: "pending", kind: "account-problem" });
      const since = new Date(Date.now() - 5 * 60_000).toISOString();
      expect((await call("report_blocked_run", { runRef: "scan:board", blockedSince: since, need: "sign-in", what: "the board scan" })).decision).toMatchObject({ status: "pending" });
      expect(await call("clear_blocked_run", { runRef: "scan:board" })).toEqual({ cancelled: 1 });
      const listed = await call("list_urgent_alerts");
      expect(listed.settings).toMatchObject({ enabled: true, routeSet: true });
      expect(listed.alerts.map((a: { status: string }) => a.status)).toEqual(["cancelled", "pending", "skipped"]);
      expect(JSON.stringify(listed)).not.toMatch(/URGENT_ALERT_TOKEN/);
      expect((await call("list_urgent_alerts", { status: "pending" })).alerts).toHaveLength(1);
    } finally {
      await close();
    }
  });
});
