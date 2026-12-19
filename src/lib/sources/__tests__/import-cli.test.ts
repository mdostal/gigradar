// `npm run sources:import` end to end (#534): the CLI is spawned the way
// deploy/systemd/run.sh starts the services, against throwaway stores, and
// the gigs must land in the store the install's env file names, or in the
// caller's own store when the caller exported one.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openIsolatedDb } from "../../store/db.js";
import { STORAGE_ENV_KEYS } from "../../store/install-env.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const listings = fileURLToPath(new URL("./fixtures/gofractional-jobs-cards.json", import.meta.url));

let tmp: string;

/** A data home with a minimal config.json, plus its own vault key directory. */
function makeStore(name: string): { dataHome: string; configHome: string; dbPath: string } {
  const dataHome = path.join(tmp, name, "data");
  const configHome = path.join(tmp, name, "config");
  fs.mkdirSync(path.join(dataHome, "gigradar"), { recursive: true });
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.example.json"), "utf8")) as Record<string, unknown>;
  config.sources = [{ id: "gofractional", enabled: true }];
  delete config.accounts;
  fs.writeFileSync(path.join(dataHome, "gigradar", "config.json"), JSON.stringify(config), { mode: 0o600 });
  return { dataHome, configHome, dbPath: path.join(dataHome, "gigradar", "gigs.db") };
}

function runImport(env: Record<string, string>): { status: number | null; stderr: string } {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !(STORAGE_ENV_KEYS as readonly string[]).includes(key)));
  const result = spawnSync(
    process.execPath,
    ["--experimental-sqlite", "--import", "tsx", "src/lib/sources/import-cli.ts", "--source", "gofractional", "--listings", listings],
    { cwd: repoRoot, encoding: "utf8", env: { ...base, HOME: path.join(tmp, "home"), GIGRADAR_DISABLE_NOTIFICATIONS: "1", ...env } as NodeJS.ProcessEnv },
  );
  return { status: result.status, stderr: result.stderr };
}

function gigCount(dbPath: string): number {
  if (!fs.existsSync(dbPath)) return 0;
  const db = openIsolatedDb(dbPath);
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM gigs").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-import-cli-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("sources:import data directory (#534)", () => {
  it("imports into the install's store with no storage variables exported", () => {
    const install = makeStore("install");
    const envFile = path.join(tmp, "service.env");
    fs.writeFileSync(envFile, `XDG_DATA_HOME=${install.dataHome}\nXDG_CONFIG_HOME=${install.configHome}\n`);

    const result = runImport({ GIGRADAR_SERVICE_ENV: envFile });

    expect(result.status, result.stderr).toBe(0);
    expect(gigCount(install.dbPath)).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(tmp, "home", ".local", "share", "gigradar", "gigs.db"))).toBe(false);
  }, 60_000);

  it("imports into the caller's store when it exported XDG_DATA_HOME, even if the file names a database", () => {
    const install = makeStore("install");
    const scratch = makeStore("scratch");
    const envFile = path.join(tmp, "service.env");
    fs.writeFileSync(
      envFile,
      `XDG_DATA_HOME=${install.dataHome}\nXDG_CONFIG_HOME=${install.configHome}\nGIGRADAR_DB_PATH=${install.dbPath}\n`,
    );

    const result = runImport({ GIGRADAR_SERVICE_ENV: envFile, XDG_DATA_HOME: scratch.dataHome, XDG_CONFIG_HOME: scratch.configHome });

    expect(result.status, result.stderr).toBe(0);
    expect(gigCount(scratch.dbPath)).toBeGreaterThan(0);
    expect(fs.existsSync(install.dbPath)).toBe(false);
  }, 60_000);
});
