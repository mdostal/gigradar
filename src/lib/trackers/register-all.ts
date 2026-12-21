import { axialTracker } from "./axialsearch.js";
import communityRecipes from "./community.json";
import { trackerFromRecipe, trackerRecipe } from "./recipe.js";
import { localTrackerRecipes } from "./local-recipes.js";
// Registers every built-in status tracker, once. A private tracker
// registers itself from the user layer with registerTracker() and is
// picked up by everything that calls listTrackers() (reconcile_statuses,
// the scheduler's daily sync, the dashboard's sync menu).
import { ateamTracker, braintrustTracker } from "./applied-list.js";
import { myGreenhouseTracker, workdayTracker } from "./ats-portals.js";
import { gofractionalTracker } from "./gofractional.js";
import { builtinTracker, diceTracker, glassdoorTracker, indeedTracker, talenthopTracker, zipRecruiterTracker } from "./job-boards.js";
import { linkedinTracker } from "./linkedin.js";
import { getTracker, registerTracker, listTrackers, trackerSourceId, type StatusTracker } from "./tracker.js";
import { wellfoundTracker } from "./wellfound.js";

const fractionalJobsTracker: StatusTracker = {
  id: "fractionaljobs",
  label: "FractionalJobs",
  auth: "none",
  statusSource: "mail-only",
  listUrl: "https://www.fractionaljobs.io/talent",
  labels: {},
};

export const BUILTIN_TRACKERS: readonly StatusTracker[] = [
  ateamTracker,
  axialTracker,
  braintrustTracker,
  builtinTracker,
  diceTracker,
  fractionalJobsTracker,
  glassdoorTracker,
  gofractionalTracker,
  indeedTracker,
  linkedinTracker,
  myGreenhouseTracker,
  talenthopTracker,
  wellfoundTracker,
  workdayTracker,
  zipRecruiterTracker,
  ...communityRecipes.map((recipe) => trackerFromRecipe(trackerRecipe.parse(recipe))),
];

export function registerAllTrackers(): void {
  for (const tracker of BUILTIN_TRACKERS) {
    if (!getTracker(tracker.id)) registerTracker(tracker);
  }
  for (const recipe of localTrackerRecipes()) {
    if (!getTracker(recipe.id)) registerTracker(trackerFromRecipe(recipe));
  }
}

export function registeredTrackerSourceIds(): string[] {
  registerAllTrackers();
  return listTrackers().map(trackerSourceId);
}
