import { runningDashboard } from "../local-address.js";

/** Asks the running dashboard itself, at its direct address, so a stopped front door never reads as "down". */
export async function probeDashboard(): Promise<"up" | "down"> {
  const dashboard = runningDashboard();
  if (!dashboard) return "down";

  try {
    const response = await fetch(new URL("/api/health", dashboard.direct), {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return "down";
    }
    const health = await response.json();
    return health?.service === "gigradar" && health.ok === true ? "up" : "down";
  } catch {
    return "down";
  }
}
