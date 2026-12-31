/**
 * Urgent texts (PANT-4904): the log of every decision, the two events that
 * do not come from Cardea (an account problem confirmed on the site, a run
 * blocked on the owner), and a manual "send what is due now".
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readRawConfig } from "../../lib/config/save.js";
import { listUrgentAlerts } from "../../lib/store/urgent-alerts.js";
import { clearBlockedRun, reportAccountProblem, reportBlockedRun } from "../../lib/urgent/decide.js";
import { deliverUrgentAlerts } from "../../lib/urgent/deliver.js";
import { urgentSettingsFrom } from "../../lib/urgent/settings.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";

const settings = () => urgentSettingsFrom(readRawConfig());

export function registerUrgentAlertTools(server: McpServer): void {
  server.registerTool(
    "list_urgent_alerts",
    {
      title: "List urgent-text decisions",
      description: "Every decision about texting the owner, newest first: pending, sent, skipped (with why, e.g. a cold sender or a duplicate) or cancelled. A pending one with lastError has not reached Cardea yet. Also shows the current urgentAlerts settings, without the token.",
      inputSchema: {
        status: z.enum(["pending", "sent", "skipped", "cancelled"]).optional(),
        limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
      },
      annotations: READ_ONLY,
    },
    ({ status, limit }) => runTool(() => {
      const s = settings();
      return {
        settings: { enabled: s.enabled, kinds: s.kinds, hours: s.hours ?? null, timeZone: s.timeZone, routeSet: !!s.send, blockedRunMinutes: s.blockedRunMinutes },
        alerts: listUrgentAlerts({ ...(status ? { status } : {}), limit: limit ?? 50 }),
      };
    }),
  );

  server.registerTool(
    "report_account_problem",
    {
      title: "Report an account problem confirmed on the site",
      description: "A security or payment problem on one of the owner's accounts (config.accounts). Set confirmedOnSite only after checking by signing in to the site directly, never through a mail's link; an unconfirmed report is logged and never texted. One text per account, problem and day.",
      inputSchema: {
        accountId: z.string().min(1).describe("An id from config.accounts."),
        problem: z.enum(["security", "payment"]),
        confirmedOnSite: z.boolean(),
      },
      annotations: WRITE,
    },
    (input) => runTool(() => ({ decision: reportAccountProblem(input, readRawConfig(), settings()) })),
  );

  server.registerTool(
    "report_blocked_run",
    {
      title: "Report a run blocked on the owner",
      description: "A run waiting on something only the owner can clear (a sign-in, a human check). The text goes out once it has waited urgentAlerts.blockedRunMinutes (default 60) and only if not cleared first. `what` is a short name, no secrets or message text.",
      inputSchema: {
        runRef: z.string().min(1).max(120).describe('Stable reference, e.g. "scan:exampleboard".'),
        blockedSince: z.iso.datetime({ offset: true }),
        need: z.enum(["sign-in", "human-check"]),
        what: z.string().min(1).max(120),
      },
      annotations: WRITE,
    },
    (input) => runTool(() => ({ decision: reportBlockedRun(input, settings()) })),
  );

  server.registerTool(
    "clear_blocked_run",
    {
      title: "Clear a blocked run",
      description: "The block is gone: cancel its text if it has not gone out yet. Returns how many were cancelled.",
      inputSchema: { runRef: z.string().min(1).max(120) },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ runRef }) => runTool(() => ({ cancelled: clearBlockedRun(runRef) })),
  );

  server.registerTool(
    "send_urgent_alerts",
    {
      title: "Hand due urgent texts to Cardea",
      description: "Send every pending alert that is due to Cardea now (the scheduler also does this every minute). Each alert is sent at most once; a failure keeps it pending and raises an issue.",
      inputSchema: {},
      annotations: WRITE_OPEN_WORLD,
    },
    () => runTool(() => deliverUrgentAlerts(settings())),
  );
}
