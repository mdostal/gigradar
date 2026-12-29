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
import { resolveEnvString } from "../config/load.js";
import { peekRawConfig, saveConfig } from "../config/save.js";
import type { StorageState } from "../auth/browser-session.js";
import { sessionBackendFrom, type SessionBackend, type SessionBackendId } from "../auth/session-backend.js";
import { sessionStatePathFor } from "../auth/session-capture.js";
import { needsBrowserSessionAuth } from "../auth/session-readiness.js";
import { openSessionBackend } from "../auth/session-store.js";
import type { SourceConfig } from "../types.js";

export interface SessionPlacement {
  sourceId: string;
  /** Where the source reads its session from, or "unknown" for a setting GigRadar does not recognise. */
  backend: SessionBackendId | "unknown";
}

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

/** Every source that signs in with a browser session, and where that session lives. */
export function sessionPlacements(raw: Record<string, unknown>): SessionPlacement[] {
  return rawSources(raw)
    .filter((s) => s.enabled !== false && (needsBrowserSessionAuth(s) || placementOf(s) !== "local"))
    .map((s) => ({ sourceId: s.id, backend: placementOf(s) }));
}

/** The sources still reading their session from Portunus: switching Portunus off would strand them. */
export function sourcesOnPortunus(raw: Record<string, unknown>): string[] {
  return rawSources(raw).filter((s) => placementOf(s) === "portunus").map((s) => s.id);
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
}

const realDeps: MoveDeps = {
  readConfig: peekRawConfig,
  saveConfig: (edits) => {
    const result = saveConfig(edits);
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  },
  open: openSessionBackend,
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
  if (index < 0) return { ok: false, error: `There is no source "${sourceId}".` };
  const source = sources[index] as SourceConfig;
  const from = placementOf(source);
  if (from === to) return { ok: true, moved: false, message: `${sourceId} already keeps its session ${to === "portunus" ? "in Portunus" : "in the local vault"}.` };
  if (from !== "local" && from !== "portunus") {
    return { ok: false, error: `${sourceId} reads its session from ${from === "pantheon" ? "the Pantheon vault" : "an unrecognised backend"}; move it in Settings first.` };
  }

  let localPath: string;
  try {
    localPath = localPathOf(source);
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

  const settings: Record<string, unknown> = { ...(source.settings ?? {}) };
  if (to === "portunus") settings.sessionBackend = "portunus";
  else delete settings.sessionBackend;
  const nextSources = sources.map((s, i) => (i === index ? { ...source, settings } : s));
  const saved = deps.saveConfig({ sources: nextSources });
  if (!saved.ok) {
    return { ok: false, error: `The session was copied to ${where(to)}, but saving the setting failed: ${saved.error ?? "unknown error"}` };
  }
  return { ok: true, moved: true, message: `${sourceId} now keeps its session in ${where(to)}.` };
}
