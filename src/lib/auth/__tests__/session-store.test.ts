import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSessionReadiness } from "../session-readiness.js";
import { sessionBackendFrom } from "../session-backend.js";
import { openSessionBackend } from "../session-store.js";
import type { StorageState } from "../browser-session.js";

const canary = "synthetic-session-value";
const state: StorageState = {
  cookies: [{
    name: "sid", value: canary, domain: ".gofractional.com", path: "/",
    expires: -1, httpOnly: true, secure: true, sameSite: "Lax",
  }],
  origins: [],
};

let directory: string;
let localPath: string;
let sharedPath: string;
let contents: string;
let status: number;
let requests: unknown[];

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-session-store-"));
  localPath = path.join(directory, "data", "gigradar", "gofractional-session.json");
  sharedPath = path.join(directory, "shared");
  fs.mkdirSync(sharedPath);
  vi.stubEnv("XDG_DATA_HOME", path.join(directory, "data"));
  vi.stubEnv("XDG_CONFIG_HOME", path.join(directory, "config"));
  vi.stubEnv("PANTHEON_SECRETS_SHARED_DIR", sharedPath);
  vi.stubEnv("PATH", path.join(directory, "no-host-binaries"));

  contents = JSON.stringify(state);
  status = 200;
  requests = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push({ url: req.url, method: req.method, ...body });
    if (status === 200) {
      fs.writeFileSync(body.path, `${body.key}=${contents}\n`, { mode: 0o600 });
    }
    res.writeHead(status).end(status === 200 ? "" : canary);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  vi.stubEnv("PANTHEON_CORE_API_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe.each(["local", "pantheon"] as const)("%s session backend contract", (id) => {
  const cfg = {
    id: "gofractional",
    enabled: true,
    settings: id === "local" ? {} : { sessionBackend: id },
  };

  it("loads the selected session and exposes only readiness to its caller", async () => {
    const backendId = sessionBackendFrom(cfg);
    expect(backendId).toBe(id);
    const backend = openSessionBackend(cfg.id, backendId, localPath);
    if (id === "local") {
      await backend.write(state);
      expect(fs.readFileSync(localPath, "utf8")).not.toContain(canary);
    }
    await expect(backend.read()).resolves.toEqual(state);
    await expect(checkSessionReadiness(cfg)).resolves.toBe("connected");
    if (id === "pantheon") {
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({
        url: "/api/secrets/inject", method: "POST", target: "file", format: "env",
        tags: "provider=gofractional,kind=browser-session,project=gigradar",
        key: "GIGRADAR_SESSION",
      });
      expect(fs.readdirSync(sharedPath)).toEqual([]);
      expect(fs.existsSync(localPath)).toBe(false);
    }
  });

  it("rejects a missing session", async () => {
    status = 404;
    const backend = openSessionBackend(cfg.id, sessionBackendFrom(cfg), localPath);
    await expect(backend.read()).rejects.toThrow(id === "local" ? /no storageState file/ : /Check the vault entry/);
    await expect(checkSessionReadiness(cfg)).resolves.toBe("needs-login");
  });
});

it("fails closed on a bad vault payload and rejects local capture", async () => {
  const local = openSessionBackend("gofractional", undefined, localPath);
  await local.write(state);
  const vault = openSessionBackend("gofractional", "pantheon", localPath);
  contents = `{"secret":"${canary}"`;
  await expect(vault.read()).rejects.toThrow(/facade connection\.$/);
  contents = JSON.stringify({ secret: canary });
  await expect(vault.read()).rejects.toThrow(/invalid storageState shape\.$/);
  await expect(vault.write({ cookies: [], origins: [] })).rejects.toThrow(/read-only/);
  await expect(local.read()).resolves.toEqual(state);
  expect(fs.readdirSync(sharedPath)).toEqual([]);
});
