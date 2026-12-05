import {
  HIRINGCAFE_SPEC,
  hiringCafeReader,
  himalayasSource,
  JOOBLE_SPEC,
  joobleReader,
  LENSA_SPEC,
  lensaReader,
  remotiveSource,
  SIMPLYHIRED_SPEC,
  simplyHiredReader,
  weWorkRemotelySource,
} from "./free-boards.js";
import { jobBoardSource } from "./job-boards.js";
import { registerSource } from "./source.js";

/**
 * Registers the free-tier long-tail and aggregator boards (PANT-1965):
 * Remotive, Himalayas and We Work Remotely from their public feeds, and
 * Lensa, Jooble, SimplyHired and Hiring Cafe through the browser extractor.
 * Read-only: no SubmitAdapter is registered for any of them. See
 * free-boards.ts.
 */
export const lensaSource = jobBoardSource(LENSA_SPEC, lensaReader);
export const joobleSource = jobBoardSource(JOOBLE_SPEC, joobleReader);
export const simplyHiredSource = jobBoardSource(SIMPLYHIRED_SPEC, simplyHiredReader);
export const hiringCafeSource = jobBoardSource(HIRINGCAFE_SPEC, hiringCafeReader);
export { himalayasSource, remotiveSource, weWorkRemotelySource };

for (const source of [remotiveSource, himalayasSource, weWorkRemotelySource, lensaSource, joobleSource, simplyHiredSource, hiringCafeSource]) registerSource(source);
