import {
  BUILTIN_SIGNED_IN_SPEC,
  builtinSignedInReader,
  DICE_SPEC,
  diceReader,
  GLASSDOOR_SPEC,
  glassdoorReader,
  INDEED_SPEC,
  indeedReader,
  jobBoardSource,
  MONSTER_SPEC,
  monsterReader,
  ZIPRECRUITER_SPEC,
  zipRecruiterReader,
} from "./job-boards.js";
import { registerSource } from "./source.js";

/**
 * Registers the signed-in job-board sources (PANT-1963): Indeed,
 * ZipRecruiter, Dice, Glassdoor, Monster (PANT-3981) and Built In's signed-in pages. Wellfound
 * registers from wellfound.ts and the public Built In source from
 * builtin.ts. See job-boards.ts; NOT LIVE-VERIFIED.
 */
export const indeedSource = jobBoardSource(INDEED_SPEC, indeedReader);
export const zipRecruiterSource = jobBoardSource(ZIPRECRUITER_SPEC, zipRecruiterReader);
export const diceSource = jobBoardSource(DICE_SPEC, diceReader);
export const glassdoorSource = jobBoardSource(GLASSDOOR_SPEC, glassdoorReader);
export const monsterSource = jobBoardSource(MONSTER_SPEC, monsterReader);
export const builtinSignedInSource = jobBoardSource(BUILTIN_SIGNED_IN_SPEC, builtinSignedInReader);

for (const source of [indeedSource, zipRecruiterSource, diceSource, glassdoorSource, monsterSource, builtinSignedInSource]) registerSource(source);
