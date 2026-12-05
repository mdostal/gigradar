// Which boards the "Sync statuses" menu lists: every registered status
// tracker (src/lib/trackers/tracker.ts), read on the server and passed to
// the client menu as plain {id, label} pairs. A tracker registered later,
// built in or from the user layer, appears with no change here or in the
// menu (#289).
import { registerAllTrackers } from "@/lib/trackers/register-all";
import { listTrackers } from "@/lib/trackers/tracker";

export interface SyncStatusSource {
  id: string;
  label: string;
}

export function syncStatusSources(): SyncStatusSource[] {
  registerAllTrackers();
  return listTrackers().filter((t) => t.statusSource !== "mail-only").map((t) => ({ id: t.id, label: t.label }));
}
