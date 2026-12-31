import { sendDesktopNotification } from "../notify/desktop.js";
import { listIssues, raiseIssue, resolveIssue } from "../notify/issues.js";
import { tickNotifications } from "../notify/tick.js";
import { getLastScanCycle } from "../store/scan-cycles.js";
import { probeDashboard } from "./dashboard-health.js";

async function reportOutage(source: string, title: string, message: string | null) {
  if (message) {
    console.error(`gigradar watchdog: ${message}`);
    await raiseIssue({ source, title, message, severity: "error" });
    return;
  }
  for (const issue of listIssues({ open: true })) {
    if (issue.source === source) resolveIssue(issue.id);
  }
}

function sweepOutage(completedAt: string | undefined, now: number): string | null {
  const maxAgeHours = Number(process.env.GIGRADAR_SWEEP_MAX_AGE_HOURS ?? 26);
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    throw new Error("GIGRADAR_SWEEP_MAX_AGE_HOURS must be a positive number");
  }
  if (!completedAt) return "No completed sweep has been recorded.";
  return now - Date.parse(completedAt) > maxAgeHours * 3600000
    ? `No sweep completed in the past ${maxAgeHours} hours. Last completion: ${completedAt}.`
    : null;
}

async function check() {
  const dashboard = await probeDashboard();
  const t3 = process.env.GIGRADAR_EXPECT_T3_SWEEP === "1";
  const cycle = getLastScanCycle(t3 ? { trigger: "t3-scheduled" } : {});
  const outage = sweepOutage(cycle?.completedAt, Date.now());
  await reportOutage("watchdog:dashboard", "Dashboard unavailable",
    dashboard === "down" ? "The local dashboard health check failed." : null);
  await reportOutage("watchdog:sweep", "Sweep overdue",
    outage && t3 ? `Scheduled T3 sweep: ${outage}` : outage);
  // The scheduler normally sends notifications. When it is what stopped, this still does.
  await tickNotifications({ backup: true, send: (n) => sendDesktopNotification(n, { waitForClick: false }) });
}

check().catch((error: unknown) => {
  console.error("gigradar watchdog: check failed", error);
  process.exitCode = 1;
});
