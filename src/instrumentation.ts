/** Next.js calls this once when the dashboard's server starts, before the first request. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // `next build` may load this too, and a build is not a running dashboard.
    if (process.env.NEXT_PHASE === "phase-production-build") return;
    const { startProcessHeartbeat } = await import("./lib/status/code-freshness.js");
    startProcessHeartbeat("dashboard");
  }
}
