"use server";

import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "../profile-binding";
import { isReleaseVersion } from "@/lib/update/manifest";
import { serviceLayout } from "@/lib/update/service-host";
import { readUpdateState, writeUpdateRequest } from "@/lib/update/state";

// The dashboard only leaves a request; the updater service (deploy/systemd/
// gigradar-update@.path) runs it outside the dashboard, which it restarts.
// Bound like every action, though an update is install-wide: serviceLayout()
// always uses the owner's data directory.

export async function requestUpdateAction(input: { target: string; confirmBreaking: boolean }): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const target = input.target.replace(/^v/i, "");
    if (!isReleaseVersion(target)) throw new Error(`${JSON.stringify(input.target)} is not a release version.`);
    const layout = serviceLayout();
    writeUpdateRequest(layout.root, {
      action: "update",
      target,
      confirmBreaking: input.confirmBreaking,
      requestedAt: new Date().toISOString(),
    }, readUpdateState(layout.location.dataDir));
    revalidatePath("/settings");
    return actionOk(null);
  } catch (error) {
    return actionErr(error);
  }
}

export async function requestRestoreAction(input: { snapshotId: string }): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const layout = serviceLayout();
    writeUpdateRequest(layout.root, {
      action: "restore",
      snapshotId: input.snapshotId,
      confirmBreaking: false,
      requestedAt: new Date().toISOString(),
    }, readUpdateState(layout.location.dataDir));
    revalidatePath("/settings");
    return actionOk(null);
  } catch (error) {
    return actionErr(error);
  }
}
