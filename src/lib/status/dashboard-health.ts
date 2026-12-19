export async function probeDashboard(): Promise<"up" | "down"> {
  const port = process.env.GIGRADAR_DASHBOARD_PORT ?? process.env.GIGRADAR_PORT ?? "3000";
  if (!/^\d{1,5}$/.test(port)) return "down";

  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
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
