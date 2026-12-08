// Who may change autoFire.killSwitch (owner decision, PANT-1879): anyone
// may turn it ON, only the owner may clear it. Agents reach gigradar
// through MCP and the Pantheon adapter; the owner through the dashboard.
// Every change records who made it and when, so a cleared switch always
// shows owner provenance.
import type { KillSwitchActor } from "../types.js";

export const AGENT_KILL_SWITCH_CLEAR_ERROR =
  "only the owner can turn the kill switch off, from the dashboard (Automation section); an agent may only turn it on";

export interface KillSwitchPatch {
  killSwitch: boolean;
  killSwitchSetBy: KillSwitchActor;
  killSwitchSetAt: string;
}

/** The autoFire patch for setting the kill switch to `on` as `actor`. Throws when an agent tries to clear it. */
export function killSwitchPatch(on: boolean, actor: KillSwitchActor, now: string = new Date().toISOString()): KillSwitchPatch {
  if (!on && actor !== "owner") throw new Error(AGENT_KILL_SWITCH_CLEAR_ERROR);
  return { killSwitch: on, killSwitchSetBy: actor, killSwitchSetAt: now };
}

/**
 * Checks an autoFire patch on its way to disk: a patch that clears the
 * switch must carry owner provenance. Returns an error message, or null.
 */
export function killSwitchPatchError(patch: Record<string, unknown> | undefined): string | null {
  if (!patch || patch.killSwitch !== false) return null;
  return patch.killSwitchSetBy === "owner" ? null : AGENT_KILL_SWITCH_CLEAR_ERROR;
}

/**
 * Checks the whole autoFire section before and after a write, whichever
 * path changed it: a switch that was on and is now off must carry a fresh
 * owner stamp. Returns an error message, or null.
 */
export function killSwitchTransitionError(before: unknown, after: unknown): string | null {
  const prev = asRecord(before);
  const next = asRecord(after);
  if (prev.killSwitch !== true || next.killSwitch === true) return null;
  const freshOwnerStamp = next.killSwitchSetBy === "owner" && typeof next.killSwitchSetAt === "string" && next.killSwitchSetAt !== prev.killSwitchSetAt;
  return freshOwnerStamp ? null : AGENT_KILL_SWITCH_CLEAR_ERROR;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
