import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { renderBoard, startDemo } from "../demo.mjs";

const demos: Awaited<ReturnType<typeof startDemo>>[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const demo of demos.splice(0)) await demo.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function start() {
  const demo = await startDemo();
  demos.push(demo);
  return demo;
}

it("serves a populated board without config or a key, in under a minute", async () => {
  const before = performance.now();
  const demo = await start();
  const response = await fetch(demo.url);
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(performance.now() - before).toBeLessThan(60_000);
  expect(html.match(/<article /g)).toHaveLength(7);
  expect(html).toContain("Sending is unavailable");
  expect(html).toContain("Scam warning: requests an upfront equipment payment");
  expect(html).toContain('href="/?status=all#quillfern-cto"');
  expect(html).toContain('id="quillfern-cto"');
  expect(html).not.toMatch(/<script|<form|https?:\/\//);
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
});

it("ignores real data overrides and creates a fresh private folder each time", async () => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-demo-sentinel-"));
  dirs.push(real);
  const data = path.join(real, "gigradar");
  fs.mkdirSync(data);
  for (const file of ["config.json", "gigs.db", ".env"]) fs.writeFileSync(path.join(data, file), "REAL DATA SENTINEL");
  vi.stubEnv("XDG_DATA_HOME", real);
  vi.stubEnv("XDG_CONFIG_HOME", real);
  vi.stubEnv("LOCALAPPDATA", real);
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(data, "gigs.db"));
  vi.stubEnv("GIGRADAR_PROFILE", "someone-else");
  vi.stubEnv("GIGRADAR_PORT", "1");
  const first = await start();
  const second = await start();
  expect(first.dataDir).not.toBe(second.dataDir);
  expect(first.dataDir.startsWith(real)).toBe(false);
  const html = await (await fetch(first.url)).text();
  expect(html).not.toContain("REAL DATA SENTINEL");
  expect(fs.readdirSync(data).sort()).toEqual([".env", "config.json", "gigs.db"]);
  for (const file of fs.readdirSync(data)) expect(fs.readFileSync(path.join(data, file), "utf8")).toBe("REAL DATA SENTINEL");
  expect(fs.readdirSync(first.dataDir)).toEqual(["listings.json"]);
  if (process.platform !== "win32") expect(fs.statSync(first.dataDir).mode & 0o777).toBe(0o700);
});

it("has no write routes, application APIs or arbitrary file access", async () => {
  const demo = await start();
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const response = await fetch(`${demo.url}/api/send`, { method });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  }
  for (const route of ["/api/send", "/api/config", "/config", "/listings.json", "/.env", "/%2e%2e/config.json"]) {
    expect((await fetch(`${demo.url}${route}`)).status).toBe(404);
  }
  const foreignHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    http.get(demo.url, { headers: { host: "attacker.example" } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).once("error", reject);
  });
  expect(foreignHostStatus).toBe(403);
  const head = await fetch(demo.url, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
});

it("filters sample listings and rejects unknown filters", async () => {
  const demo = await start();
  for (const [filter, count] of [["match", 3], ["review", 1], ["scam", 1], ["repost", 1], ["rejected", 1]] as const) {
    const response = await fetch(`${demo.url}/?status=${filter}`);
    expect(response.status).toBe(200);
    expect((await response.text()).match(/<article /g)).toHaveLength(count);
  }
  for (const filter of ["missing", "__proto__", "constructor"]) {
    expect((await fetch(`${demo.url}/?status=${filter}`)).status).toBe(400);
  }
});

it("renders listing text as text, not HTML", () => {
  const html = renderBoard([{ id: "safe", title: '<script>alert("x")</script>', company: "A & B", status: "match", description: "<img src=x>", reasons: ["<b>fake</b>"], score: 1 }]);
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain("A &amp; B");
});

it("the installed CLI serves the demo and removes its data on SIGTERM", async () => {
  const child = spawn(process.execPath, ["scripts/gigradar-cli.mjs", "demo", "--no-open"], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  let output = "";
  try {
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout.on("data", data => { output += data; if (output.includes("Ctrl-C stops")) resolve(); });
      child.once("error", reject);
      child.once("exit", () => reject(new Error("CLI exited before readiness")));
    });
    await ready;
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)![0];
    const dataDir = output.match(/Demo data: (.+)/)![1]!;
    expect((await fetch(url)).status).toBe(200);
    expect(fs.existsSync(dataDir)).toBe(true);
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(fs.existsSync(dataDir)).toBe(false);
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
});
