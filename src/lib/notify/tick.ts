// Runs delivery for each search profile (#660, PANT-4782). The scheduler
// ticks every minute. The dashboard and the watchdog are backups: they tick
// too, but only while no scheduler does, so an install without a scheduler
// (or with one that stopped) still tells the person what matters.
import { listProfiles } from "../profiles/registry.js";
import { getDb } from "../store/db.js";
import { activeProfileId, DEFAULT_PROFILE_ID, runInProfile } from "../store/profile-context.js";
import { readDeliveryConfig } from "./config.js";
import { deliverNotifications } from "./deliver.js";
import { desktopNotificationsDisabled, type DesktopNotification } from "./desktop.js";

const SCHEDULER_TICK = "scheduler-tick";
/** A scheduler that has not ticked for this long is not running. */
const SCHEDULER_SILENT_MS = 5 * 60_000;

export interface TickOptions {
  now?: Date;
  send?: (notification: DesktopNotification) => Promise<void>;
  /** Set by a process that only stands in for the scheduler. */
  backup?: boolean;
}

/** A process started for one profile serves that one; otherwise every active profile. */
function profilesToServe(): { id: string; label: string }[] {
  const own = { id: activeProfileId(), label: "" };
  if (process.env.GIGRADAR_PROFILE?.trim()) return [own];
  try {
    return listProfiles().filter((p) => p.status === "active").map((p) => ({ id: p.id, label: p.isDefault ? "" : p.label }));
  } catch (error) {
    console.warn("gigradar notify: could not list search profiles:", error instanceof Error ? error.message : error);
    return [{ id: DEFAULT_PROFILE_ID, label: "" }];
  }
}

function schedulerIsRunning(now: Date): boolean {
  const row = getDb().prepare("SELECT value FROM notification_state WHERE key = ?").get(SCHEDULER_TICK) as { value: string } | undefined;
  return row !== undefined && now.getTime() - Date.parse(row.value) < SCHEDULER_SILENT_MS;
}

/** One tick for every profile. One profile's failure does not silence the others. */
export async function tickNotifications(opts: TickOptions = {}): Promise<DesktopNotification[]> {
  const now = opts.now ?? new Date();
  // A process that may not show a popup must not use one up either.
  if (opts.backup && desktopNotificationsDisabled()) return [];
  const sent: DesktopNotification[] = [];
  for (const { id, label } of profilesToServe()) {
    try {
      sent.push(...await runInProfile(id, async () => {
        if (opts.backup) {
          if (schedulerIsRunning(now)) return [];
        } else {
          getDb().prepare("INSERT INTO notification_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
            .run(SCHEDULER_TICK, now.toISOString());
        }
        const { config, timeZone } = readDeliveryConfig();
        return deliverNotifications(config, { now, timeZone, send: opts.send, forPerson: label });
      }));
    } catch (error) {
      console.warn(`gigradar notify: notifications failed for search profile "${id}":`, error instanceof Error ? error.message : error);
    }
  }
  return sent;
}

/** The dashboard's stand-in ticks. Never holds the process open. */
export function startBackupNotifications(everyMs = 60_000): NodeJS.Timeout {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void tickNotifications({ backup: true }).finally(() => { busy = false; });
  }, everyMs);
  timer.unref();
  return timer;
}
