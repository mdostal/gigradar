/**
 * Portunus as GigRadar's session vault, set up from Settings → Plugins
 * (PANT-3931) with no `.env` edit: per sign-in source, "Move to Portunus"
 * copies the captured session from the local vault into Portunus, reads it
 * back to check the copy, and only then points the source at Portunus
 * (`settings.sessionBackend: "portunus"`). "Move back" does the reverse.
 *
 * A session only ever travels through `openSessionBackend()` (stdin and a
 * private temp file, never argv), and no session value or backend error
 * text reaches a return value or a log: a backend error can carry cookie
 * text, so the messages here are fixed sentences.
 */
import { existsSync } from "node:fs";
import { resolveEnvString } from "../config/load.js";
import { peekRawConfig, saveConfig } from "../config/save.js";
import type { StorageState } from "../auth/browser-session.js";
import { sessionBackendFrom, type SessionBackend, type SessionBackendId } from "../auth/session-backend.js";
import { sessionStatePathFor } from "../auth/session-capture.js";
import { needsBrowserSessionAuth } from "../auth/session-readiness.js";
import { openSessionBackend } from "../auth/session-store.js";
import { vaultSessionSources } from "../store/session-health.js";
import type { SourceConfig } from "../types.js";

export interface SessionPlacement {
  sourceId: string;
  /** Where the source reads its session from, or "unknown" for a setting GigRadar does not recognise. */
  backend: SessionBackendId | "unknown";
  /**
   * True when no setting names Portunus but the keepalive and inbox reads
   * use a session they found in the vault (`storedSource()`), which they do
   * for a source with no local session file and no backend setting.
   */
  implicit?: boolean;
}

/** What the session placement reads besides config: the vault rows the keepalive recorded, and the local session files. */
export interface SessionProbe {
  vaultIds(): string[];
  localExists(path: string): boolean;
}

export const realSessionProbe: SessionProbe = {
  vaultIds: () => {
    try {
      return vaultSessionSources();
    } catch {
      return [];
    }
  },
  localExists: (path) => existsSync(path),
};

function rawSources(raw: Record<string, unknown>): SourceConfig[] {
  return Array.isArray(raw.sources)
    ? raw.sources.filter((s): s is SourceConfig => typeof s === "object" && s !== null && typeof (s as SourceConfig).id === "string")
    : [];
}

function placementOf(source: SourceConfig): SessionBackendId | "unknown" {
  try {
    return sessionBackendFrom(source);
  } catch {
    return "unknown";
  }
}

/** Mirrors `storedSource()`: no backend setting, no session file path, no local file, and the vault has a record. */
function implicitlyInVault(sourceId: string, source: SourceConfig | undefined, probe: SessionProbe, vault: Set<string>): boolean {
  if (source && (source.enabled === false || source.settings?.sessionBackend || source.settings?.sessionStatePath)) return false;
  return vault.has(sourceId) && !probe.localExists(sessionStatePathFor(sourceId));
}

/** Where `source` reads its session from, counting a session the keepalive found in the vault. */
function effectivePlacement(sourceId: string, source: SourceConfig | undefined, probe: SessionProbe, vault: Set<string>): SessionPlacement {
  if (implicitlyInVault(sourceId, source, probe, vault)) return { sourceId, backend: "portunus", implicit: true };
  return { sourceId, backend: source ? placementOf(source) : "local" };
}

/**
 * Every source that signs in with a browser session, and where that
 * session lives. A source on Portunus is listed even when disabled, so it
 * can always be moved back; so is a session found in the vault for a
 * source config does not list.
 */
export function sessionPlacements(raw: Record<string, unknown>, probe: SessionProbe = realSessionProbe): SessionPlacement[] {
  const vault = new Set(probe.vaultIds());
  const sources = rawSources(raw);
  const configured = sources
    .map((s) => ({ source: s, placement: effectivePlacement(s.id, s, probe, vault) }))
    .filter(({ source, placement }) => placement.backend === "portunus"
      || (source.enabled !== false && (needsBrowserSessionAuth(source) || placement.backend !== "local")))
    .map(({ placement }) => placement);
  const known = new Set(sources.map((s) => s.id));
  const unlisted = [...vault].filter((id) => !known.has(id)).map((id) => effectivePlacement(id, undefined, probe, vault))
    .filter((p) => p.backend === "portunus");
  return [...configured, ...unlisted];
}

/** The sources reading their session from Portunus: switching Portunus off would strand them. */
export function sourcesOnPortunus(raw: Record<string, unknown>, probe: SessionProbe = realSessionProbe): string[] {
  return sessionPlacements(raw, probe).filter((p) => p.backend === "portunus").map((p) => p.sourceId);
}

/** Key order does not matter; anything else does. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function sameSession(a: StorageState, b: StorageState): boolean {
  return canonical(a) === canonical(b);
}

export interface MoveDeps {
  readConfig: () => Record<string, unknown>;
  saveConfig: (edits: Record<string, unknown>) => { ok: boolean; error?: string };
  open: (sourceId: string, backend: SessionBackendId, localPath?: string) => SessionBackend;
  probe: SessionProbe;
}

const realDeps: MoveDeps = {
  readConfig: peekRawConfig,
  saveConfig: (edits) => {
    const result = saveConfig(edits);
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  },
  open: openSessionBackend,
  probe: realSessionProbe,
};

function localPathOf(source: SourceConfig): string {
  const configured = source.settings?.sessionStatePath;
  return typeof configured === "string" && configured.length > 0
    ? resolveEnvString(configured, "session state path")
    : sessionStatePathFor(source.id);
}

export type MoveResult = { ok: true; moved: boolean; message: string } | { ok: false; error: string };

/**
 * Moves one source's session between the local vault and Portunus. The
 * config changes only after the copy reads back identical, so a failure at
 * any step leaves the source reading where it did before. The old copy is
 * kept (the local file stays encrypted at rest; a Portunus record expires
 * on its own TTL), so moving back never needs a new sign-in.
 */
export async function moveSession(sourceId: string, to: "local" | "portunus", deps: MoveDeps = realDeps): Promise<MoveResult> {
  const raw = deps.readConfig();
  const sources = Array.isArray(raw.sources) ? (raw.sources as unknown[]) : [];
  const index = sources.findIndex((s) => typeof s === "object" && s !== null && (s as SourceConfig).id === sourceId);
  const configured = index >= 0 ? (sources[index] as SourceConfig) : undefined;
  const vault = new Set(deps.probe.vaultIds());
  if (!configured && !vault.has(sourceId)) return { ok: false, error: `There is no source "${sourceId}".` };
  const { backend: from, implicit } = effectivePlacement(sourceId, configured, deps.probe, vault);
  if (from === to) return { ok: true, moved: false, message: `${sourceId} already keeps its session ${to === "portunus" ? "in Portunus" : "in the local vault"}.` };
  if (from !== "local" && from !== "portunus") {
    return { ok: false, error: `${sourceId} reads its session from ${from === "pantheon" ? "the Pantheon vault" : "an unrecognised backend"}; move it in Settings first.` };
  }
  // A source config does not list can only have been found in the vault; it moves back to the default local file.
  if (!configured && to === "portunus") return { ok: false, error: `There is no source "${sourceId}".` };

  let localPath: string;
  try {
    localPath = configured ? localPathOf(configured) : sessionStatePathFor(sourceId);
  } catch {
    return { ok: false, error: `${sourceId}'s session file path refers to an environment variable that is not set.` };
  }
  const where = (b: SessionBackendId) => (b === "portunus" ? "Portunus" : "the local vault");

  let session: StorageState;
  try {
    session = await deps.open(sourceId, from, from === "local" ? localPath : undefined).read();
  } catch {
    return { ok: false, error: `Could not read ${sourceId}'s session from ${where(from)}. Capture the login again, then move it.` };
  }
  const target = deps.open(sourceId, to, to === "local" ? localPath : undefined);
  try {
    await target.write(session);
  } catch {
    return { ok: false, error: `Could not write ${sourceId}'s session to ${where(to)}. Nothing changed.` };
  }
  let copy: StorageState;
  try {
    copy = await target.read();
  } catch {
    return { ok: false, error: `Wrote ${sourceId}'s session to ${where(to)} but could not read it back. Nothing changed.` };
  }
  if (!sameSession(session, copy)) {
    return { ok: false, error: `The copy of ${sourceId}'s session in ${where(to)} does not match the original. Nothing changed.` };
  }

  // The local file now exists, which is what an unlisted source's keepalive and inbox read look for first.
  if (!configured) return { ok: true, moved: true, message: `${sourceId} now keeps its session in the local vault.` };
  // Written out, not left absent: an explicit "local" stops the keepalive and Capture Login from picking the vault copy up again.
  const settings: Record<string, unknown> = { ...(configured.settings ?? {}), sessionBackend: to };
  const nextSources = sources.map((s, i) => (i === index ? { ...configured, settings } : s));
  const saved = deps.saveConfig({ sources: nextSources });
  if (!saved.ok) {
    return { ok: false, error: `The session was copied to ${where(to)}, but saving the setting failed: ${saved.error ?? "unknown error"}` };
  }
  return { ok: true, moved: true, message: `${sourceId} now keeps its session in ${where(to)}${implicit ? "; the copy found in Portunus is kept" : ""}.` };
}
