// ATS driver registry. Same shape as registerSource() (sources/source.ts)
// and registerSubmitAdapter() (submit/adapter.ts): a user-layer plugin
// registers a private driver with zero core edits.
import type { AtsDriver } from "./types.js";

const registry = new Map<string, AtsDriver>();

export function registerAtsDriver(driver: AtsDriver): void {
  if (registry.has(driver.id)) throw new Error(`duplicate ATS driver id: ${driver.id}`);
  registry.set(driver.id, driver);
}

export function getAtsDriver(id: string): AtsDriver | undefined {
  return registry.get(id);
}

/** The first registered driver whose matches() accepts `url`. A driver that throws in matches() does not match. */
export function resolveAtsDriver(url: string, html?: string): AtsDriver | undefined {
  for (const driver of registry.values()) {
    try {
      if (driver.matches(url, html)) return driver;
    } catch {
      // A malformed URL is simply not this driver's.
    }
  }
  return undefined;
}

export function listAtsDrivers(): AtsDriver[] {
  return [...registry.values()];
}
