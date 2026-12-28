// A dashboard is listed as a running program from its start, not from its
// first page. Its own server and store: nothing here ever sends a request.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";

test("next start writes one dashboard row before the first page is opened, and SIGTERM removes it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-e2e-programs-"));
  const file = path.join(dir, "gigs.db");
  const server = spawn(process.execPath, ["--experimental-sqlite", "node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "3101"], {
    env: { ...process.env, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir, GIGRADAR_DB_PATH: file },
    stdio: "ignore",
  });
  const roles = () => {
    if (!fs.existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT role, pid FROM process_instances").all().map((row) => ({ ...row }));
    } catch {
      return []; // the server is still creating the store
    } finally {
      db.close();
    }
  };
  try {
    await expect.poll(roles, { timeout: 30_000 }).toEqual([{ role: "dashboard", pid: server.pid }]);
    const ended = once(server, "exit");
    server.kill("SIGTERM");
    await ended;
    expect(roles()).toEqual([]);
  } finally {
    server.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
