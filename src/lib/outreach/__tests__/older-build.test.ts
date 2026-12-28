// A build from before outreach approval must stop, not send without asking (PANT-3743). Runs only with
//   GIGRADAR_OLD_BUILD=<a checkout of an older gigradar, with node_modules> npx vitest run src/lib/outreach
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { peekRawConfig } from "../../config/save.js";
import { closeDb } from "../../store/db.js";
import { fakeVotum } from "../../votum/testing/fake-votum.js";
import { outreachApprovalCommand as run } from "../switch.js";

const old = process.env.GIGRADAR_OLD_BUILD;
const EXAMPLE = { ...JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../../config.example.json"), "utf8")) as Record<string, unknown>, sources: [] };

it.skipIf(!old)("an older build neither loads nor saves the config while approval is on, and does both again after off", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-old-"));
  const votum = await fakeVotum();
  vi.stubEnv("XDG_DATA_HOME", path.join(root, "new"));
  fs.mkdirSync(path.join(root, "new", "gigradar"), { recursive: true });
  fs.mkdirSync(path.join(root, "old", "gigradar"), { recursive: true });
  fs.writeFileSync(path.join(root, "new", "gigradar", "config.json"), JSON.stringify({ ...EXAMPLE, schedulingPolicy: { mode: "auto" } }));

  const script = path.join(root, "try.mts");
  const module = (file: string) => JSON.stringify(pathToFileURL(path.join(old!, file)).href);
  /** What the older build makes of the config this build wrote. It gets a copy of its own. */
  const tryOld = () => {
    const file = path.join(root, "old", "gigradar", "config.json");
    const config = JSON.stringify(peekRawConfig());
    fs.writeFileSync(file, config, { mode: 0o600 });
    const code = `const { loadConfig } = await import(${module("src/lib/config/load.ts")}); const { saveConfig } = await import(${module("src/lib/config/save.ts")});
      const load = (() => { try { loadConfig(); return "ok"; } catch (e) { return e.message; } })(); const saved = saveConfig({});
      console.log("RESULT" + JSON.stringify({ load, save: saved.ok ? "ok" : saved.error }));`;
    fs.writeFileSync(script, code);
    const out = execFileSync(process.execPath, ["--experimental-sqlite", "--import", pathToFileURL(path.join(old!, "node_modules/tsx/dist/loader.mjs")).href, script],
      { cwd: old, encoding: "utf8", env: { ...process.env, XDG_DATA_HOME: path.join(root, "old") }, stdio: ["ignore", "pipe", "ignore"] });
    return JSON.parse(out.slice(out.indexOf("RESULT") + 6)) as { load: string; save: string };
  };

  try {
    expect(tryOld()).toEqual({ load: "ok", save: "ok" });
    await run(["on", "--person", "alice@example.com", "--socket", votum.settings.socket, "--opener-file", votum.settings.openerFile]);
    const refused = tryOld();
    expect(refused.load).toMatch(/schedulingPolicy.*outreachApproval/s);
    expect(refused.save).toMatch(/schedulingPolicy.*outreachApproval/s);
    await run(["off"]);
    expect(tryOld()).toEqual({ load: "ok", save: "ok" });
  } finally {
    closeDb();
    await votum.close();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
