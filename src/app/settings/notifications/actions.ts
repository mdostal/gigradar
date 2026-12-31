"use server";

// Settings → Notifications (PANT-4782): saves what may interrupt the person.
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";
import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { readRawConfig, saveConfig } from "@/lib/config/save";
import { NOTIFICATION_KINDS, type NotificationSettings } from "@/lib/notify/policy";

/**
 * Keeps the other `notify` keys (the webhook reference). A popup for new
 * matches is stored as `notifyOnGreenMatch`, the switch the Config page also
 * shows, so the two can't disagree; only "summary" needs its own entry.
 */
export async function saveNotificationSettingsAction(settings: NotificationSettings): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const raw = readRawConfig();
    const notify = typeof raw.notify === "object" && raw.notify !== null && !Array.isArray(raw.notify) ? raw.notify : {};
    const kinds = Object.fromEntries(NOTIFICATION_KINDS
      .filter((kind) => kind !== "new-match" || settings.kinds[kind] === "summary")
      .map((kind) => [kind, settings.kinds[kind]]));
    const { quietHours, callsInQuietHours, maxPerDay, summaryTime, sourceDownAfterHours, callLeadMinutes } = settings;
    const saved = saveConfig({
      notify: { ...notify, kinds, quietHours, callsInQuietHours, maxPerDay, summaryTime, sourceDownAfterHours, callLeadMinutes },
      notifyOnGreenMatch: settings.kinds["new-match"] === "on",
    });
    if (!saved.ok) return actionErr(new Error(saved.error));
    revalidatePath("/settings/notifications");
    revalidatePath("/config");
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}
