// The words a breaking update is announced with (#757). The settings card
// and the desktop app's dialog both use these, so the owner reads the same
// thing wherever the update starts.

/** The line above the reasons list. */
export function breakingSummary(target: string): string {
  return `Updating to ${target} is breaking. A snapshot is taken first, and you can restore it.`;
}

/** The button that says go after reading the reasons. */
export function confirmBreakingLabel(target: string): string {
  return `I have read this, update to ${target}`;
}
