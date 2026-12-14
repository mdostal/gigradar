import {
  hnBuildersSource,
  redditForHireSource,
  RFP_BOARD_SOURCES,
  samGovRfpsSource,
  stateRfpBoardsSource,
} from "./rfp-boards.js";
import { registerSource } from "./source.js";

/**
 * Registers the RFP & high-intent forum/board discovery sources:
 * Hacker News Builders (`hn-builders`), Reddit ForHire (`reddit-forhire`),
 * SAM.gov Federal RFPs (`sam-gov-rfps`), and State & Local RFP Boards
 * (`state-rfp-boards`). Read-only, incremental feeds. See rfp-boards.ts.
 */
export { hnBuildersSource, redditForHireSource, samGovRfpsSource, stateRfpBoardsSource };

for (const source of RFP_BOARD_SOURCES) registerSource(source);
