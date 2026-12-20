// Registers the ATS drivers that ship with the core. Call it once at the
// start of a process that applies; it is safe to call again. A user-layer
// plugin registers its own private drivers with registerAtsDriver() and
// needs no edit here.
import { ashbyDriver } from "./drivers/ashby.js";
import { ateamDriver } from "./drivers/ateam.js";
import { bambooHrDriver } from "./drivers/bamboohr.js";
import { eightfoldDriver } from "./drivers/eightfold.js";
import { greenhouseDriver } from "./drivers/greenhouse.js";
import { indeedDriver, zipRecruiterDriver } from "./drivers/job-board-apply.js";
import { laddersDriver } from "./drivers/ladders.js";
import { linkedInDriver } from "./drivers/linkedin.js";
import { leverDriver } from "./drivers/lever.js";
import { smartRecruitersDriver } from "./drivers/smartrecruiters.js";
import { filloutDriver, tallyDriver, typeformDriver } from "./drivers/survey-forms.js";
import { workableDriver } from "./drivers/workable.js";
import { getAtsDriver, registerAtsDriver } from "./registry.js";
import type { AtsDriver } from "./types.js";

export const BUILTIN_ATS_DRIVERS: AtsDriver[] = [greenhouseDriver, ateamDriver, smartRecruitersDriver, workableDriver, ashbyDriver, leverDriver, linkedInDriver, laddersDriver, indeedDriver, zipRecruiterDriver, bambooHrDriver, eightfoldDriver, filloutDriver, typeformDriver, tallyDriver];

export function registerBuiltinAtsDrivers(): void {
  for (const driver of BUILTIN_ATS_DRIVERS) {
    if (!getAtsDriver(driver.id)) registerAtsDriver(driver);
  }
}
