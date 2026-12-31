// Electron main process — the desktop-window runtime mode alongside the
// existing (unchanged) `npm run dev`/`start` browser mode. See
// docs/ARCHITECTURE.md's "Running the dashboard" section and
// .pHive/epics/electron-wrapper/docs/design-discussion.md for the full
// rationale.
//
// Non-negotiable architecture: server code never runs inside Electron's own
// main-process runtime. This file only spawns the EXISTING `npm run start`
// script as a genuine child process (the system's own Node, same as
// `npm run dev`/`start` already require today) and points a BrowserWindow
// at it once it's actually ready. This sidesteps ever needing to know
// whether Electron's own bundled Node honors `--experimental-sqlite` the
// same way a plain `node` invocation does — Electron's runtime never loads
// `node:sqlite` at all.
//
// Terminal-launched, not a double-clickable packaged app (explicitly out of
// scope for this story): this process inherits a normal shell's PATH,
// which the spawned child needs to resolve `npm`/`node` and which
// Playwright's Capture Login flow needs for its own browser launch. A
// GUI-launched/packaged app would NOT get this for free.
import { app, BrowserWindow, dialog } from "electron";
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { waitForReadyLine } from "./server-ready.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let child: ChildProcess | null = null;
let win: BrowserWindow | null = null;

/** Kills the spawned `next start` tree, not just the `npm` wrapper process.
 * `child` is spawned with `detached: true` (see below) specifically so it
 * gets its own process group — `npm run start` itself spawns `next start`
 * as a further child, and signaling only the `npm` pid does not reliably
 * propagate to that grandchild. Signaling the negative pid targets the
 * whole group, so no server is left running for the
 * next launch. Safe to call multiple times (window-all-closed AND before-quit
 * both call this) and safe to call after the child already exited. */
function killChild(): void {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    child = null;
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    // Process group may already be gone — nothing left to clean up.
  }
  child = null;
}

function showFatalDialog(title: string, message: string): void {
  dialog.showErrorBox(title, message);
}

async function main(): Promise<void> {
  // runner-registry-and-sidecar-lifecycle epic: killChild() below already
  // handles GRACEFUL Electron quits (process group SIGTERM); this env var
  // pair covers the case killChild() structurally cannot -- an external
  // SIGKILL/force-quit sent directly to THIS process, which never runs
  // killChild() at all. parent-liveness-guard.cjs (loaded via
  // NODE_OPTIONS=--require, same mechanism the Tauri sidecar uses in
  // src-tauri/src/lib.rs) polls GIGRADAR_PARENT_PID and self-exits once
  // it's gone -- `npm run start` inherits both env vars down to the real
  // `next start` node process the same way it inherits the rest of this environment.
  const parentLivenessGuard = path.join(REPO_ROOT, "scripts", "parent-liveness-guard.cjs");
  child = spawn("npm", ["run", "start"], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_OPTIONS: `--experimental-sqlite --require ${parentLivenessGuard}`,
      GIGRADAR_PARENT_PID: String(process.pid),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  // Keep a bounded tail of stderr so a startup failure's dialog can show
  // something actionable (e.g. the real stack trace) instead of
  // a bare "it didn't start" message. Also mirrored to this process's own
  // stdout/stderr so `npm run electron`'s terminal shows the server's
  // normal logs, same as running `npm run start` directly would.
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4000);
  });
  child.stdout?.pipe(process.stdout);
  child.stderr?.pipe(process.stderr);

  const childExitedEarly = new Promise<never>((_resolve, reject) => {
    child?.once("exit", (code, signal) => {
      reject(new Error(`gigradar server process exited early (code ${code}, signal ${signal}) before becoming ready.`));
    });
  });

  let direct: string;
  try {
    // Whichever settles first wins: the server printing its address, or the
    // child ending before it did, so a dead child never costs the full wait.
    // The server picks its own port, so there is no port to clash over here.
    if (!child.stdout) throw new Error("gigradar's server has no output to read its address from.");
    direct = await Promise.race([waitForReadyLine(child.stdout), childExitedEarly]);
  } catch (err) {
    const detail = stderrTail ? `\n\n${stderrTail}` : "";
    showFatalDialog("gigradar — failed to start", `${err instanceof Error ? err.message : String(err)}${detail}`);
    killChild();
    app.quit();
    return;
  }

  win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: "gigradar",
  });
  win.on("closed", () => {
    win = null;
  });
  await win.loadURL(direct);
}

app.whenReady().then(main);

// Not just the happy-path close event: quitting via the Dock/Cmd+Q on
// macOS fires before-quit without necessarily firing window-all-closed
// first, and vice versa closing the last window doesn't always mean the
// app is quitting on every platform. Both call killChild() (idempotent) so
// the spawned `next start` process is never left orphaned
// regardless of which shutdown path the user takes.
app.on("window-all-closed", () => {
  killChild();
  app.quit();
});

app.on("before-quit", () => {
  killChild();
});
