import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyInstallEnv, DEFAULT_INSTALL_ENV_PATH, installEnvPath } from "../install-env.js";
import { getDefaultDataDir } from "../path.js";

let tmp: string;
let envFile: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-install-env-"));
  envFile = path.join(tmp, "service.env");
  fs.writeFileSync(
    envFile,
    [
      "XDG_DATA_HOME=/srv/state/xdg-data",
      'export XDG_CONFIG_HOME="/srv/state/xdg-config"',
      "GIGRADAR_DB_PATH=/srv/state/xdg-data/gigradar/gigs.db",
      "GIGRADAR_DASHBOARD_PORT=3917",
      "PATH=/opt/node22/bin:/usr/bin",
    ].join("\n"),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("applyInstallEnv (#534)", () => {
  it("resolves the configured data directory when no variables are exported", () => {
    vi.stubEnv("XDG_DATA_HOME", "");
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("GIGRADAR_DB_PATH", "");

    expect(applyInstallEnv(process.env, envFile)).toEqual(["XDG_DATA_HOME", "XDG_CONFIG_HOME", "GIGRADAR_DB_PATH"]);
    expect(getDefaultDataDir()).toBe(path.join("/srv/state/xdg-data", "gigradar"));
    expect(process.env.XDG_CONFIG_HOME).toBe("/srv/state/xdg-config");
    expect(process.env.GIGRADAR_DB_PATH).toBe("/srv/state/xdg-data/gigradar/gigs.db");
  });

  it("takes nothing when any storage variable is exported", () => {
    vi.stubEnv("XDG_DATA_HOME", "/home/me/data");
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("GIGRADAR_DB_PATH", "");

    expect(applyInstallEnv(process.env, envFile)).toEqual([]);
    expect(getDefaultDataDir()).toBe(path.join("/home/me/data", "gigradar"));
    expect(process.env.XDG_CONFIG_HOME).toBe("");
    expect(process.env.GIGRADAR_DB_PATH).toBe("");
  });

  it("takes nothing when a storage value is not an absolute path", () => {
    fs.writeFileSync(envFile, "XDG_DATA_HOME=$STATE/xdg-data\nGIGRADAR_DB_PATH=/srv/state/gigs.db\n");
    const env: Record<string, string | undefined> = {};
    expect(applyInstallEnv(env, envFile)).toEqual([]);
    expect(env).toEqual({});

    fs.writeFileSync(envFile, "XDG_DATA_HOME=~/data\n");
    expect(applyInstallEnv(env, envFile)).toEqual([]);
  });

  it("takes only the storage variables", () => {
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };
    applyInstallEnv(env, envFile);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GIGRADAR_DASHBOARD_PORT).toBeUndefined();
  });

  it("changes nothing without an install env file", () => {
    vi.stubEnv("XDG_DATA_HOME", "");
    const env: Record<string, string | undefined> = {};
    expect(applyInstallEnv(env, path.join(tmp, "missing.env"))).toEqual([]);
    expect(env).toEqual({});
    if (process.platform !== "win32") expect(getDefaultDataDir()).toBe(path.join(os.homedir(), ".local", "share", "gigradar"));
  });

  it("reads GIGRADAR_SERVICE_ENV, else the file run.sh sources", () => {
    expect(installEnvPath({})).toBe(DEFAULT_INSTALL_ENV_PATH);
    expect(installEnvPath({ GIGRADAR_SERVICE_ENV: envFile })).toBe(envFile);
  });
});
