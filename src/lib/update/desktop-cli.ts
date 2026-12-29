// The desktop app's update steps as a one-shot program (#757). The Rust
// updater (src-tauri/src/updater.rs) runs it with the bundled Node, from
// `resources/server/desktop-update.mjs` (bundled by
// scripts/prepare-tauri-sidecars.sh), and reads one JSON object from stdout:
//
//   desktop-update.mjs plan    --current X --target Y
//   desktop-update.mjs prepare --current X --target Y [--confirm-breaking]
//   desktop-update.mjs finish  --current X --port N
//   desktop-update.mjs restore --current X --snapshot ID [--rollback] [--to Y]
//   desktop-update.mjs record  --current X --status S --message M [--to Y] [--snapshot ID]
//
// The version comes from the bundle (Tauri's package info): inside the .app
// there is no package.json beside the code to read it from.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { peekRawConfig } from "../config/save.js";
import { openIsolatedDb } from "../store/db.js";
import { getDefaultDataDir } from "../store/path.js";
import { findBusyWork } from "./busy.js";
import { finishDesktopUpdate, planDesktopUpdate, prepareDesktopUpdate, recordDesktopResult, restoreDesktopSnapshot, type DesktopDeps } from "./desktop.js";
import { DEFAULT_RELEASE_FEED, fetchFeed, readReleaseKey } from "./feed.js";
import { checkDashboard, checkStore, guardedSettingsFingerprint } from "./health.js";
import { isReleaseVersion } from "./manifest.js";
import { redactUrls } from "./runner.js";
import type { UpdateState } from "./state.js";

const RECORDABLE = new Set<UpdateState["status"]>(["failed", "rollback-failed", "restore-failed"]);

function deps(argv: string[], value: (flag: string) => string | undefined): DesktopDeps {
  const current = value("--current")?.replace(/^v/i, "") ?? "";
  if (!isReleaseVersion(current)) throw new Error("--current must be the running release version");
  const dataDir = getDefaultDataDir();
  const dbPath = process.env.GIGRADAR_DB_PATH?.trim() || path.join(dataDir, "gigs.db");
  // The public key ships beside this program (resources/server/release/).
  const keyDir = value("--key-dir") ?? path.dirname(fileURLToPath(import.meta.url));
  const retention = Number(process.env.GIGRADAR_SNAPSHOT_RETENTION_DAYS);
  const port = Number(value("--port"));
  return {
    location: { dataDir, dbPath },
    current,
    releases: () => fetchFeed(process.env.GIGRADAR_RELEASE_FEED?.trim() || DEFAULT_RELEASE_FEED, readReleaseKey(keyDir)),
    findBusyWork: () => {
      const db = openIsolatedDb(dbPath);
      try {
        return findBusyWork({ db });
      } finally {
        db.close();
      }
    },
    guardedSettings: () => guardedSettingsFingerprint(peekRawConfig()),
    async healthCheck(expectedSchema) {
      const dashboard = Number.isInteger(port) && port > 0 ? await checkDashboard({ port }) : ["no dashboard port was given to check"];
      // The dashboard opened the store by now, so its schema marks are written.
      // No MCP check: the app does not ship the MCP server, its clients run
      // it from a checkout (`npm run mcp`, docs/mcp-setup.md).
      return [...checkStore(dbPath, expectedSchema), ...dashboard];
    },
    retentionDays: Number.isFinite(retention) && retention > 0 ? retention : undefined,
  };
}

async function run(argv: string[]): Promise<unknown> {
  const value = (flag: string) => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const command = argv[0];
  const d = deps(argv, value);
  const target = value("--target")?.replace(/^v/i, "");
  switch (command) {
    case "plan":
      if (!target) throw new Error("plan needs --target");
      return planDesktopUpdate(d, target);
    case "prepare":
      if (!target) throw new Error("prepare needs --target");
      return prepareDesktopUpdate(d, { target, confirmBreaking: argv.includes("--confirm-breaking") });
    case "finish":
      return finishDesktopUpdate(d);
    case "restore": {
      const snapshotId = value("--snapshot");
      if (!snapshotId) throw new Error("restore needs --snapshot");
      return restoreDesktopSnapshot(d, { snapshotId, rollback: argv.includes("--rollback"), to: value("--to") ?? null });
    }
    case "record": {
      const status = value("--status") as UpdateState["status"] | undefined;
      if (!status || !RECORDABLE.has(status)) throw new Error("record needs --status failed, rollback-failed or restore-failed");
      recordDesktopResult(d, { status, to: value("--to") ?? null, message: value("--message") ?? "", snapshotId: value("--snapshot") });
      return { status: "recorded" };
    }
    default:
      throw new Error(`unknown command ${JSON.stringify(command)}`);
  }
}

// Exits once the line is written: pipes are asynchronous on macOS, and the
// MCP server or a timer may otherwise keep the program alive.
const reply = (value: unknown, code: number) => process.stdout.write(`${JSON.stringify(value)}\n`, () => process.exit(code));

run(process.argv.slice(2)).then(
  (result) => reply(result, 0),
  (error: unknown) => reply({ status: "error", message: redactUrls(error instanceof Error ? error.message : String(error)) }, 1),
);
