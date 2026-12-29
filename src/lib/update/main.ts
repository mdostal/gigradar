// The updater program for a service install (#667). systemd starts it
// (gigradar-update@.path) when the dashboard leaves an update request; it
// can also be run by hand:
//   bash deploy/systemd/run.sh update [--target X.Y.Z] [--confirm-breaking] [--restore <snapshot-id>]
// It runs outside the dashboard and scheduler, so stopping them does not stop it.
import fs from "node:fs";
import path from "node:path";
import { isReleaseVersion } from "./manifest.js";
import { redactUrls, runRestore, runUpdate } from "./runner.js";
import { createServiceHost, isReadyCodeDir, serviceLayout } from "./service-host.js";
import { listSnapshots, verifySnapshot } from "./snapshot.js";
import { readUpdateState, stateFromResult, takeUpdateRequest, writeUpdateState, type UpdateRequest } from "./state.js";

function fromArgs(argv: string[]): UpdateRequest {
  const value = (flag: string) => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const snapshotId = value("--restore");
  return {
    action: snapshotId ? "restore" : "update",
    // The release tag (`v0.60.0`) names the same version.
    target: value("--target")?.replace(/^v/i, ""),
    confirmBreaking: argv.includes("--confirm-breaking"),
    snapshotId,
    requestedAt: new Date().toISOString(),
  };
}

async function main(): Promise<number> {
  const layout = serviceLayout();
  const dataDir = layout.location.dataDir;
  const stamp = () => new Date().toISOString();
  // Taken before anything else can fail, so a request never stays behind.
  const taken = takeUpdateRequest(layout.root);
  const before = readUpdateState(dataDir);
  let from = "unknown";
  // Whatever ends this run early, the card gets a result instead of "running".
  const failed = (message: string) => writeUpdateState(dataDir, { status: "failed", from, to: null, at: stamp(), message: redactUrls(message) });
  process.once("SIGTERM", () => {
    failed("The updater was stopped before it finished. Check the running version; Restore puts the latest snapshot back if needed.");
    process.exit(143);
  });

  try {
    const host = createServiceHost(layout);
    from = host.currentVersion();

    // The command line counts only when no request was left: a request that
    // does not parse must not turn into "update to the newest".
    if (taken && "invalid" in taken) {
      failed("The update request could not be read; nothing was changed. Ask again from the Updates card.");
      return 1;
    }
    const request = taken?.request ?? fromArgs(process.argv.slice(2));
    // A request file is checked when it is read; --target is checked here.
    if (request.target !== undefined && !isReleaseVersion(request.target)) {
      failed(`${JSON.stringify(request.target)} is not a release version (like 0.60.0); nothing was changed.`);
      return 1;
    }
    writeUpdateState(dataDir, { status: "running", from, to: request.target ?? null, at: stamp(), message: request.action === "restore" ? "Restoring a snapshot." : "Updating." });

    let result;
    if (request.action === "restore") {
      const snapshot = listSnapshots(layout.location).find((entry) => entry.id === request.snapshotId);
      const fail = (message: string) => {
        writeUpdateState(dataDir, { status: "restore-failed", from, to: null, at: stamp(), message, snapshotId: snapshot?.id });
        return 1;
      };
      if (!snapshot) return fail(`There is no snapshot ${request.snapshotId ?? ""}.`.trim());
      // Checked before anything stops, so a bad snapshot changes nothing.
      const problems = verifySnapshot(snapshot.dir);
      if (problems.length > 0) return fail(`Snapshot ${snapshot.id} failed its check, nothing was changed: ${problems.join("; ")}.`);
      // The code the snapshot was taken under: the folder the last update
      // switched away from, else that version's release folder, if it is still built.
      const candidates = [before?.snapshotId === snapshot.id ? before.previousDir : undefined, isReleaseVersion(snapshot.fromVersion) ? path.join(layout.releases, snapshot.fromVersion) : undefined];
      const codeDir = candidates.find((dir): dir is string => dir !== undefined && fs.existsSync(dir) && isReadyCodeDir(dir, snapshot.fromVersion));
      result = await runRestore(host, snapshot, { codeDir });
    } else {
      result = await runUpdate(host, { target: request.target, confirmBreaking: request.confirmBreaking });
      if (result.status === "updated") host.pruneSnapshots();
    }
    writeUpdateState(dataDir, stateFromResult(result));
    console.log(result.message);
    return ["updated", "up-to-date", "restored", "needs-confirmation", "busy"].includes(result.status) ? 0 : 1;
  } catch (error) {
    const message = redactUrls(error instanceof Error ? error.message : String(error));
    failed(`The updater failed: ${message}`);
    console.error(message);
    return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(redactUrls(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  },
);
