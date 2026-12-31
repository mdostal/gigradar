"use server";

// "Check again" on a source, status sync or mailbox that has stopped working
// (PANT-4782): one real attempt right now, on the part that failed. A success
// ends the outage and resolves its issue, as a scheduled run would.
import { revalidatePath } from "next/cache";
import { renderedProfile } from "@/app/profile-binding";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { loadConfig } from "@/lib/config/load";
import { isMailboxSource, sweepMailbox } from "@/lib/inbox/mailboxes";
import { recordSourceSuccess, type OutageChannel } from "@/lib/notify/outages";
import { enterProfile } from "@/lib/store/profile-context";
import { syncTracker } from "@/lib/trackers/reconcile";
import { registerAllTrackers } from "@/lib/trackers/register-all";
import { retrySourceAction } from "./actions";

async function attempt(sourceId: string, channel: OutageChannel): Promise<void> {
  if (channel === "scan") {
    const result = await retrySourceAction(sourceId);
    if (!result.ok) throw new Error(result.error);
    return;
  }
  const config = loadConfig();
  if (channel === "mailbox") {
    const source = config.sources.find((s) => s.id === sourceId && isMailboxSource(s));
    if (!source) throw new Error("This mailbox is no longer connected.");
    const result = await sweepMailbox(source, new Set());
    if (result.outcome !== "ok") throw new Error(result.error ?? "The mailbox could not be read.");
    return;
  }
  registerAllTrackers();
  const result = await syncTracker(sourceId, config);
  if (result.outcome === "partial" || result.outcome === "parse-failed") throw new Error("The page opened, but not all of its applications could be read.");
  recordSourceSuccess(sourceId, "tracker");
}

export async function checkAgainAction(sourceId: string, channel: OutageChannel): Promise<ActionResult<{ working: true }>> {
  enterProfile(await renderedProfile());
  try {
    await attempt(sourceId, channel);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/issues");
  revalidatePath("/");
  return actionOk({ working: true });
}
