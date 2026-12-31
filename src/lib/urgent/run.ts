/**
 * Runs urgent-alert delivery for the owner (PANT-4904): every minute from
 * the scheduler, so new alerts go out within a minute and held ones (the owner's
 * hours, a run blocked long enough) go out on time. Settings come from the
 * raw config: the send token stays a reference until deliver.ts reads it.
 */
import { readRawConfig } from "../config/save.js";
import { DEFAULT_PROFILE_ID, runInProfile } from "../store/profile-context.js";
import { deliverUrgentAlerts, type DeliveryReport } from "./deliver.js";
import { urgentSettingsFrom } from "./settings.js";

export function deliverOwnerUrgentAlerts(): Promise<DeliveryReport> {
  return runInProfile(DEFAULT_PROFILE_ID, () => deliverUrgentAlerts(urgentSettingsFrom(readRawConfig())));
}

/** Logs a failed run without its detail beyond the error's message (which never holds the token). */
export function deliverOwnerUrgentAlertsQuietly(): Promise<void> {
  return deliverOwnerUrgentAlerts().then(() => undefined, (e: unknown) => {
    console.error("gigradar urgent: delivery run failed:", e instanceof Error ? e.message : "unknown error");
  });
}

export function startUrgentAlertDelivery(intervalMs = 60_000): { stop: () => void } {
  const handle = setInterval(() => void deliverOwnerUrgentAlertsQuietly(), intervalMs);
  handle.unref?.();
  return { stop: () => clearInterval(handle) };
}
