/**
 * Where the practice lesson's Kuebiko and Cardea are, and Cardea's token
 * (PANT-4336). Reached from Server Actions, so it reads the RAW config
 * (readRawConfig(), never loadConfig()) and resolves the one "env:"
 * reference through readEnvVar(), the same discipline as
 * src/lib/auth/oauth-credentials.ts. A reason names a setting or a
 * variable, never a value.
 */
import { readEnvVar } from "../config/env-store.js";
import { readRawConfig } from "../config/save.js";
import { pluginManifest } from "../plugins/manifest.js";
import { pluginBaseUrl, pluginEnabled } from "../plugins/manager.js";
import type { LocalApp } from "../plugins/local-app.js";
import type { Outcome, PracticeSetup } from "./lesson.js";

const KUEBIKO = "plugin.kuebiko";
const CARDEA = "plugin.cardea";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** True when the owner has set `practice` up, so the "Practise this" action is offered. */
export function practiceOffered(raw: Record<string, unknown>): boolean {
  const practice = record(raw.practice);
  return typeof practice.cardeaReceptionist === "string" && typeof practice.cardeaToken === "string";
}

export function practiceSetupFrom(
  raw: Record<string, unknown>,
  readVar: (name: string) => string | undefined,
  env: Record<string, string | undefined>,
  running?: (name: string) => LocalApp | null,
): Outcome<PracticeSetup> {
  const practice = record(raw.practice);
  const receptionist = practice.cardeaReceptionist;
  const tokenRef = practice.cardeaToken;
  if (typeof receptionist !== "string" || typeof tokenRef !== "string") {
    return { ok: false, reason: "Lessons are not set up. Add `practice` in Settings (docs/PANT-4336.md)." };
  }
  if (!pluginEnabled(KUEBIKO, raw)) return { ok: false, reason: "Kuebiko is switched off in Settings → Plugins." };
  if (!pluginEnabled(CARDEA, raw)) return { ok: false, reason: "Cardea is switched off in Settings → Plugins." };

  const entries = pluginManifest().plugins;
  const kuebikoEntry = entries.find((p) => p.id === KUEBIKO);
  const cardeaEntry = entries.find((p) => p.id === CARDEA);
  const kuebikoUrl = kuebikoEntry ? pluginBaseUrl(kuebikoEntry, raw, env, running) : null;
  const cardeaUrl = cardeaEntry ? pluginBaseUrl(cardeaEntry, raw, env, running) : null;
  if (!kuebikoUrl) return { ok: false, reason: "GigRadar did not find Kuebiko running. Start it, or set its address in Settings → Plugins." };
  if (!cardeaUrl) return { ok: false, reason: "GigRadar did not find Cardea running. Start it, or set its address in Settings → Plugins." };

  const varName = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(tokenRef)?.[1];
  if (!varName) return { ok: false, reason: 'practice.cardeaToken must be a reference such as "env:CARDEA_TOKEN".' };
  const token = readVar(varName);
  if (!token) return { ok: false, reason: `practice.cardeaToken names ${varName}, which is not set. Add it to .env.` };

  return { ok: true, value: { kuebikoUrl, cardeaUrl, receptionist, token } };
}

/** The setup from config.json and .env (or the process environment), read at call time. */
export function practiceSetup(): Outcome<PracticeSetup> {
  let raw: Record<string, unknown>;
  try {
    raw = readRawConfig();
  } catch {
    return { ok: false, reason: "GigRadar could not read its settings." };
  }
  return practiceSetupFrom(raw, (name) => readEnvVar(name) ?? process.env[name], process.env);
}
