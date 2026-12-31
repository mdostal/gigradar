// Every link and health check outside the server asks where the dashboard is
// instead of assuming a port (PANT-4783).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installDataDir, readState, writeState } from "../../../server/address.mjs";
import { register } from "../../../vendor/local-names/registry.mjs";
import { startSidecarHealthCheck } from "../../scheduler/sidecar-health.js";
import { dashboardBaseUrl, lastingBaseUrl, runningDashboard } from "../local-address.js";
import { probeDashboard } from "../status/dashboard-health.js";

let root: string;
let server: http.Server | undefined;
let asked: string[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-address-"));
  vi.stubEnv("XDG_DATA_HOME", path.join(root, "data"));
  // The ports GigRadar used to assume: nothing may look at them any more.
  vi.stubEnv("GIGRADAR_DASHBOARD_PORT", "1");
  vi.stubEnv("GIGRADAR_PORT", "1");
  asked = [];
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((done) => (server ? server.close(done) : done(undefined)));
  server = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A stand-in for the dashboard on a port the system picked, listed like the real one. */
async function runDashboard(): Promise<string> {
  server = http.createServer((req, res) => {
    asked.push(req.url!);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ service: "gigradar", ok: true }));
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = path.join(root, "names");
  const entry = await register("gigradar", { url, health: "/healthz", owner: "gigradar", version: "0.0.0" }, { dir });
  writeState(installDataDir(), { schema: 1, name: "gigradar", runs: [{ name: "gigradar", id: entry.id, dir, url, pid: process.pid }] });
  return url;
}

it("links to the running dashboard, unless the caller names an address", async () => {
  const url = await runDashboard();
  expect(runningDashboard()).toMatchObject({ direct: url, name: "gigradar" });
  expect(dashboardBaseUrl()).toBe(runningDashboard()!.url);
  expect(dashboardBaseUrl("http://gigradar-2.localhost/")).toBe("http://gigradar-2.localhost");
});

it("puts only an address that outlives a restart in calendar entries and emails", async () => {
  await runDashboard();
  expect(lastingBaseUrl("https://gigs.example/")).toBe("https://gigs.example");
  const dir = installDataDir();
  const state = readState(dir)!;
  fs.rmSync(path.join(root, "names"), { recursive: true });
  expect(dashboardBaseUrl()).toBe(state.runs![0].url);
  expect(lastingBaseUrl()).toBeUndefined();
});

it("gives no address when no dashboard is running", () => {
  expect(runningDashboard()).toBeNull();
  expect(dashboardBaseUrl()).toBeUndefined();
  expect(dashboardBaseUrl("  ")).toBeUndefined();
});

it("the health probes find the dashboard on its own port", async () => {
  expect(await probeDashboard()).toBe("down");
  await runDashboard();
  expect(await probeDashboard()).toBe("up");
  expect(asked).toEqual(["/api/health"]);

  let tick = () => {};
  const raiseIssueFn = vi.fn();
  const check = startSidecarHealthCheck({
    consecutiveFailureThreshold: 1,
    raiseIssueFn,
    setIntervalFn: (fn) => { tick = fn; return 0 as unknown as ReturnType<typeof setInterval>; },
    clearIntervalFn: () => {},
  });
  tick();
  await vi.waitFor(() => expect(asked).toEqual(["/api/health", "/"]));
  expect(check.getConsecutiveFailures()).toBe(0);
  expect(raiseIssueFn).not.toHaveBeenCalled();
});
