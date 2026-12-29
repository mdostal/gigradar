import type { SourceConfig } from "../types.js";
// Keep failures local to this source and prevent sharing its fetch across profiles.
export const protectedSettings = new WeakMap<object, string | undefined>();
export function hasPortunusCredentials(source: SourceConfig): boolean {
  return !!source.settings && protectedSettings.has(source.settings);
}
export function portunusProblem(source: SourceConfig): string | undefined {
  return source.settings && protectedSettings.get(source.settings);
}
