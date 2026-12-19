import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function pageConfig(text: string, port?: string) {
  const project = JSON.parse(text);
  const page = project.scripts.find((s: { name: string }) => s.name === "GigRadar");
  if (!page) throw new Error("Missing GigRadar script in t3.json");
  port ??= new URL(page.previewUrl).port || "80";
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("Invalid GIGRADAR_PORT");
  const origin = "http://127.0.0.1:" + port;
  const previewUrl = origin + "/?embed=janus&t3=1";
  const changed = page.previewUrl !== previewUrl;
  page.previewUrl = previewUrl;
  return { port, origin, previewUrl, changed, text: JSON.stringify(project, null, 2) + "\n" };
}

export async function dashboardRunning(origin: string) {
  try {
    const response = await fetch(origin + "/api/health", { redirect: "error", signal: AbortSignal.timeout(5000) });
    const health = await response.json();
    if (response.ok && health.service === "gigradar" && health.ok === true) return true;
  } catch (error) {
    if (error instanceof Error && (error.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED") return false;
  }
  throw new Error(origin + " did not identify a healthy GigRadar dashboard. Check GIGRADAR_PORT.");
}

async function main() {
  const page = pageConfig(readFileSync("t3.json", "utf8"), process.env.GIGRADAR_PORT);
  if (page.changed) throw new Error("Port differs from t3.json. Run npm run t3:install -- --write and reload the project.");
  console.log("GigRadar", page.previewUrl);
  if (await dashboardRunning(page.origin)) return;
  const child = spawn("npm", ["run", "dev", "--", "--port", page.port], { stdio: "inherit" });
  child.on("exit", code => { process.exitCode = code ?? 1; });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
