/** Next.js calls this once when the dashboard's server starts, before the first request. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // `next build` may load this too, and a build is not a running dashboard.
    if (process.env.NEXT_PHASE === "phase-production-build") return;
    const { startProcessHeartbeat } = await import("./lib/status/code-freshness.js");
    startProcessHeartbeat("dashboard");
    // PANT-4782: sends notifications while no scheduler runs.
    const { startBackupNotifications } = await import("./lib/notify/tick.js");
    startBackupNotifications();
    // PANT-3931: warn once about a plugin outside its tested version range.
    // Never awaited, so a slow probe never delays the first request.
    const { checkPluginsOnStartup } = await import("./lib/plugins/manager.js");
    void checkPluginsOnStartup();
  }
}
