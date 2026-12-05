/** The count refers to the same set of rows being read. */
export class TrackerCountGap extends Error {
  constructor(readonly read: number, readonly reported: number, message: string) {
    super(message);
    this.name = "TrackerCountGap";
  }
}
