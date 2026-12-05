// Registers every built-in status tracker, once. A private tracker
// registers itself from the user layer with registerTracker() and is
// picked up by everything that calls listTrackers() (reconcile_statuses,
// the scheduler's daily sync, the dashboard's sync menu).
import { gofractionalTracker } from "./gofractional.js";
import { linkedinTracker } from "./linkedin.js";
import { getTracker, registerTracker, type StatusTracker } from "./tracker.js";
import { wellfoundTracker } from "./wellfound.js";

const fractionalJobsTracker: StatusTracker = {
  id: "fractionaljobs",
  label: "FractionalJobs",
  auth: "none",
  statusSource: "mail-only",
  listUrl: "https://www.fractionaljobs.io/",
  labels: {},
};

export const BUILTIN_TRACKERS: readonly StatusTracker[] = [
  fractionalJobsTracker,
  gofractionalTracker,
  linkedinTracker,
  wellfoundTracker,
];

export function registerAllTrackers(): void {
  for (const tracker of BUILTIN_TRACKERS) {
    if (!getTracker(tracker.id)) registerTracker(tracker);
  }
}
