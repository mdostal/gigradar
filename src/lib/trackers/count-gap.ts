/** The count refers to the same set of rows being read. */
export class TrackerCountGap extends Error {
  constructor(readonly read: number, readonly reported: number, message: string) {
    super(message);
    this.name = "TrackerCountGap";
  }
}

/**
 * The page visibly holds job rows and none of them could be read: the
 * board's layout changed under the extractor. Recorded as a `parse-failed`
 * run with the page address, never as an empty list (an empty list would
 * look like "no applications").
 */
export class TrackerParseFailed extends Error {
  constructor(readonly pageUrl: string, readonly jobRows: number, message: string) {
    super(message);
    this.name = "TrackerParseFailed";
  }
}
