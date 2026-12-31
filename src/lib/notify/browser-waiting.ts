// A visible browser window gigradar opened because the person asked for it
// (PANT-4782). They just clicked, so by default nothing is said.
import crypto from "node:crypto";
import { recordNotificationEvent } from "./events.js";

/** Never throws: a notification must not fail a browser session that is already open. */
export function noticeBrowserWaiting(what: string): void {
  try {
    const now = Date.now();
    recordNotificationEvent({
      key: `browser:${crypto.randomUUID()}`, kind: "browser-waiting",
      title: `A browser window is open for you to ${what}`, body: "It waits until you finish there and come back.",
      // Old news once the window has timed out.
      expiresAt: new Date(now + 10 * 60_000).toISOString(),
    }, { now: new Date(now).toISOString() });
  } catch (error) {
    console.warn("gigradar: could not record that a browser window is waiting:", error instanceof Error ? error.message : error);
  }
}
