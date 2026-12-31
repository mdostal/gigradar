"use server";

import { forgetPageReadiness } from "./readiness-cache";
import { revalidatePath } from "next/cache";
import { actionErr, actionOk } from "@/lib/actions/result";
import { approvedCount } from "@/lib/apply/autofire";
import { killSwitchPatch } from "@/lib/apply/kill-switch";
import { checkCaptureReadiness, type CaptureReadiness } from "@/lib/auth/capture-guidance";
import { cancelCapture, finishCapture, getCapturePage, startCapture } from "@/lib/auth/session-capture";
import { finishEmbeddedCapture, type RawEmbeddedStorageState } from "@/lib/auth/embedded-capture";
import { sessionBackendFrom } from "@/lib/auth/session-backend";
import { buildAuthorizationUrl, deleteTokenSet, loadTokenSet, openSignInAddress, storeTokenSet } from "@/lib/auth/oauth2";
import { resolveOAuthClientCredentials } from "@/lib/auth/oauth-credentials";
import { GMAIL_PROVIDER, GMAIL_SEND_PROVIDER, gmailProviderFor } from "@/lib/auth/oauth-providers/gmail";
import { resolveLlmCredential, setEnvVar } from "@/lib/config/env-store";
import { type ConfigEdits, readRawConfig, saveConfig } from "@/lib/config/save";
import { newResumeId, saveResume } from "@/lib/documents/resume-store";
import { removeStoredResume } from "@/lib/documents/resume-ingest";
import { extractProfile } from "@/lib/profile-ingestion/extract";
import { customLlmSource } from "@/lib/sources/custom-llm-source";
import { deleteRecipe } from "@/lib/sources/custom-source-recipe";
import { workdayBoardFromUrl } from "@/lib/sources/workday-cxs";
import { getPlatform } from "@/lib/accounts/platforms";
import { portunusSwitchedOn } from "@/lib/plugins/manager";
import { probedVaultSession } from "@/lib/store/session-health";
import { GOOGLE_SSO_LOGIN_URL, GOOGLE_SSO_ORIGINS, SOURCES_OFFERING_GOOGLE_SSO, resolveAllowedOrigins, resolveLoginUrl } from "@/lib/sources/origins";
import { readSessionViaPortunus, portunusAccountFor } from "@/lib/auth/session-backend";
import type { ActionResult } from "@/lib/actions/result";
import type { ExtractProfileInput } from "@/lib/profile-ingestion/extract";
import type { Config, Profile, ResumeRecord, SourceConfig, Tier } from "@/lib/types";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

/**
 * Finds `sourceId`'s raw entry in `rawSources` and returns it as a
 * (partial-safety) `SourceConfig` — reused by both `startCaptureAction()`
 * (origins/login-URL fallback resolution) and `rawSessionBackendFor()`
 * below, rather than each re-implementing the same "find by id" scan.
 */
function rawSourceConfigFor(rawSources: unknown, sourceId: string): SourceConfig {
  const sources = Array.isArray(rawSources) ? rawSources : [];
  const entry = sources.find(
    (s): s is Record<string, unknown> => typeof s === "object" && s !== null && (s as Record<string, unknown>).id === sourceId,
  );
  return { id: sourceId, enabled: true, settings: (entry?.settings as Record<string, unknown> | undefined) ?? {} };
}

/**
 * Server Action wrapping `saveConfig()` (config-write-path) — the config
 * form's Save button calls this. Reuses the shared Server Action
 * convention (src/lib/actions/result.ts): the shared
 * `ActionResult<T>` shape (src/lib/actions/result.ts) and an explicit
 * `revalidatePath()` call after every successful mutation, so a reload of
 * `/config` never serves a stale, pre-edit version from Next's Full Route
 * Cache under a production build (see that file's header comment for the
 * exact failure mode this prevents).
 *
 * Unlike most actions, there's no try/catch here: `saveConfig()`
 * already returns `ActionResult<Config>` itself (it never throws for an
 * expected failure — a `ConfigSchema` validation failure or a write error
 * both come back as `{ok:false,error}`), so this action is a thin pass-
 * through plus the revalidate call. `edits` rides through to `saveConfig()`
 * completely unexamined — in particular, any `"env:VAR_NAME"` string inside
 * it (e.g. a source's `settings.apiKey`) is never read, resolved, or
 * otherwise touched here; this file never imports `process.env` or
 * load.ts's resolving reader.
 */
export async function saveConfigAction(edits: ConfigEdits, autoFirePatch?: Record<string, unknown>): Promise<ActionResult<Config>> {
  enterProfile(await renderedProfile());
  forgetPageReadiness();
  // The dashboard is the owner's surface: a kill switch change made here is
  // stamped with owner provenance, the only provenance allowed to clear it.
  const patch = autoFirePatch && typeof autoFirePatch.killSwitch === "boolean"
    ? { ...autoFirePatch, ...killSwitchPatch(autoFirePatch.killSwitch, "owner") }
    : autoFirePatch;
  const result = saveConfig(edits, { autoFirePatch: patch });
  if (!result.ok) return result;
  revalidatePath("/");
  return result;
}

// ---------------------------------------------------------------------------
// Session-capture actions (`session-capture-ui` story) — thin wrappers
// around `src/lib/auth/session-capture.ts`'s start/finish/cancel functions,
// reusing the exact same `ActionResult<T>` convention as `saveConfigAction`
// above. Per the config-client.tsx "Capture login" flow (see that file and
// docs/ARCHITECTURE.md's "Session-capture mechanism" section): click
// "Capture login" -> startCaptureAction() -> UI shows a waiting state with
// "I'm done"/Cancel, purely user-driven, NO polling -> either
// finishCaptureAction() or cancelCaptureAction().
// ---------------------------------------------------------------------------

/**
 * Wraps `startCapture()`: resolves `sourceId`'s login URL and origin
 * allowlist via `origins.ts`'s `resolveLoginUrl()`/`resolveAllowedOrigins()`
 * — the static `SOURCE_LOGIN_URLS`/`SOURCE_ORIGINS` registries first (every
 * existing browser-session-auth source, unchanged), a config-driven
 * fallback (`settings.loginUrl`/`settings.allowedOrigins`) second, for a
 * custom source with no static entry (llm-custom-sources epic,
 * custom-source-auth story). `startCapture()` itself never throws a generic
 * message — its errors already name the exact failure (missing Chromium
 * binary, launch failure, failed navigation) — so this action's `catch`
 * just carries that message through verbatim via `actionErr()`, never
 * replacing it with a generic "capture failed."
 *
 * No `revalidatePath()` call here: starting a capture only creates in-memory
 * Playwright state (a live `Browser`/`BrowserContext` held in
 * `session-capture.ts`'s `globalThis`-pinned map) — nothing on disk that
 * `/config`'s Server-Component render reads changes yet, so there is
 * nothing for Next's Full Route Cache to invalidate. Only
 * `finishCaptureAction()` below (which writes to `config.json`) needs it,
 * matching this app's documented "revalidate after every successful
 * *mutation*" rule (docs/ARCHITECTURE.md's "Server Actions" section) rather
 * than calling it unconditionally on every action regardless of whether
 * anything the page reads actually changed.
 *
 * oauth-session-capture-v2 epic, google-sso-session-persistence story:
 * when `sourceId` is one of `SOURCES_OFFERING_GOOGLE_SSO` (live-confirmed
 * to offer "Continue with Google" on its own login page — see origins.ts's
 * own doc comment), this tries reading a previously-captured Google
 * connection from Portunus and seeds the fresh capture's context with it —
 * so the human sees an already-authenticated "Continue with Google"
 * prompt instead of a full password/2FA re-entry. Tolerant of "no Google
 * connection saved yet" (the normal, expected first-time state) — that
 * failure is swallowed here, never surfaced as this action's own error;
 * the capture proceeds exactly as it always has, just without a seed.
 */
export async function startCaptureAction(sourceId: string): Promise<ActionResult<{ captureId: string }>> {
  enterProfile(await renderedProfile());
  const raw = readRawConfig();
  const cfg = rawSourceConfigFor(raw.sources, sourceId);

  const platform = getPlatform(sourceId);
  const loginUrl = resolveLoginUrl(sourceId, cfg) ?? platform?.signInUrl ?? platform?.home;
  if (!loginUrl) {
    return actionErr(
      new Error(`gigradar config: no login URL registered for source "${sourceId}" (see src/lib/sources/origins.ts, or set settings.loginUrl).`),
    );
  }
  const allowedOrigins = resolveAllowedOrigins(sourceId, cfg);

  let seedStorageState: Awaited<ReturnType<typeof readSessionViaPortunus>> | undefined;
  if (SOURCES_OFFERING_GOOGLE_SSO.includes(sourceId) && portunusSwitchedOn(() => raw)) {
    try {
      seedStorageState = await readSessionViaPortunus("google", portunusAccountFor());
    } catch {
      // No saved Google connection yet (or Portunus unavailable) — proceed unseeded, exactly like today.
    }
  }

  try {
    // seedStorageState passed only when actually present -- keeps the call
    // byte-identical to every pre-existing, non-Google-SSO source's own
    // unseeded call shape rather than always passing an explicit trailing
    // `undefined`.
    const { captureId } = seedStorageState
      ? await startCapture(sourceId, loginUrl, allowedOrigins, seedStorageState)
      : await startCapture(sourceId, loginUrl, allowedOrigins);
    return actionOk({ captureId });
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Finds `sourceId`'s entry in the raw (not-yet-validated) `sources` array —
 * by id, matching however many/few fields it currently carries — and
 * returns a NEW array with that entry's `settings.sessionStatePath` set to
 * `sessionStatePath`, preserving every other field on that entry (including
 * any other `settings` keys) and every other source untouched. If no entry
 * for `sourceId` exists yet (e.g. the capture button was shown for a source
 * id typed into the form but never yet saved), a new minimal entry is
 * appended rather than the write being silently dropped — capture success
 * should never be lost just because the source row hadn't been saved yet.
 */
function withSessionStatePath(
  rawSources: unknown,
  sourceId: string,
  sessionStatePath: string,
): Record<string, unknown>[] {
  const sources = Array.isArray(rawSources) ? [...(rawSources as unknown[])] : [];
  const idx = sources.findIndex(
    (s) => typeof s === "object" && s !== null && (s as Record<string, unknown>).id === sourceId,
  );

  const existing: Record<string, unknown> = idx >= 0 ? (sources[idx] as Record<string, unknown>) : { id: sourceId, enabled: true };
  const existingSettings =
    typeof existing.settings === "object" && existing.settings !== null
      ? (existing.settings as Record<string, unknown>)
      : {};

  const updated: Record<string, unknown> = {
    ...existing,
    settings: { ...existingSettings, sessionStatePath },
  };

  if (idx >= 0) {
    sources[idx] = updated;
  } else {
    sources.push(updated);
  }

  return sources as Record<string, unknown>[];
}

/**
 * Finds `sourceId`'s raw entry in `rawSources` and resolves which session
 * backend it's configured for via session-backend.ts's sessionBackendFrom()
 * — "local" (the default, when the source has no entry yet or no
 * settings.sessionBackend) or a configured vault. This is deliberately a READ of
 * whatever's already configured (set via the /config Settings editor, same
 * convention as every other per-source setting) — Capture Login itself
 * never lets the user pick a backend ad hoc.
 */
function rawSessionBackendFor(rawSources: unknown, sourceId: string) {
  const cfg = rawSourceConfigFor(rawSources, sourceId);
  if (!cfg.settings?.sessionBackend && !cfg.settings?.sessionStatePath && getPlatform(sourceId) && portunusSwitchedOn() && probedVaultSession(sourceId)) return "portunus";
  return sessionBackendFrom(cfg);
}

/**
 * Wraps `finishCapture(captureId, sessionBackend)`. `sourceId` is supplied
 * by the caller (the client already knows it — it's the same id
 * `startCaptureAction()` was called with for this row) rather than derived
 * from `captureId`, since `finishCapture()`'s return value doesn't expose
 * it. `sessionBackend` is resolved from `sourceId`'s EXISTING config
 * (`rawSessionBackendFor()` above) — set ahead of time via the /config
 * Settings editor, never chosen ad hoc in this flow.
 *
 * On a `"local"` result: AUTO-WRITES the returned path into that source's
 * `SourceConfig.settings.sessionStatePath` — reads the current raw document
 * fresh via `readRawConfig()`, merges the update in via
 * `withSessionStatePath()` above (preserving every other field/source), and
 * writes it back via `saveConfig()` (which itself re-reads config.json
 * fresh at write time — the same full-document-replace-on-save mechanism
 * every other write in this app uses, not a new risk class; see this
 * story's `risks` block). `revalidatePath("/")` runs only after that
 * write actually succeeds, so a reload never serves a stale pre-capture
 * config.json from the Full Route Cache.
 *
 * On a `"portunus"` result: nothing to persist into config.json — the
 * session now lives in Portunus, keyed by `sourceId`, and
 * `settings.sessionBackend` was already `"portunus"` (that's how this
 * action knew to pass that backend to `finishCapture()` in the first
 * place). No `saveConfig()`/`revalidatePath()` call — nothing on disk that
 * `/config`'s render depends on changed.
 *
 * On failure — either `finishCapture()` itself throwing (e.g. the
 * zero-cookies sanity check, "capture not found or already expired", or a
 * Portunus write failure) or the subsequent `saveConfig()` call (local
 * backend only) failing validation — the SPECIFIC error message is
 * returned verbatim via `actionErr()`, never a generic "capture failed"
 * string. A `finishCapture()` failure writes nothing (that guarantee lives
 * in `session-capture.ts` itself); a `saveConfig()` failure after a
 * successful LOCAL `finishCapture()` leaves the just-captured session file
 * on disk (capture succeeded) but the config.json write did not go through
 * — surfaced as an explicit error rather than silently pretending the whole
 * operation succeeded.
 */
export async function finishCaptureAction(
  captureId: string,
  sourceId: string,
): Promise<ActionResult<{ backend: "local"; path: string } | { backend: "portunus" }>> {
  enterProfile(await renderedProfile());
  forgetPageReadiness();
  const raw = readRawConfig();
  const sessionBackend = rawSessionBackendFor(raw.sources, sourceId);

  let result: Awaited<ReturnType<typeof finishCapture>>;
  try {
    result = await finishCapture(captureId, sessionBackend);
  } catch (e) {
    return actionErr(e);
  }

  if (result.backend === "portunus") {
    return actionOk({ backend: "portunus" });
  }

  const sources = withSessionStatePath(raw.sources, sourceId, result.path);

  const saveResult = saveConfig({ sources });
  if (!saveResult.ok) return actionErr(new Error(saveResult.error));

  revalidatePath("/");
  return actionOk({ backend: "local", path: result.path });
}

/**
 * true-embedded-browser epic, embedded-capture-login-flow story. The
 * packaged-Tauri-app equivalent of `startCaptureAction()` above -- but
 * unlike that action, this one never spawns a browser (Playwright/real
 * Chrome). It just resolves `sourceId`'s login URL, the SAME way
 * `startCaptureAction()` already does, so the client can call
 * `showEmbeddedWebview(loginUrl, bounds)` directly (a client-side Tauri
 * IPC call, not a Server Action) -- the embedded webview itself is
 * entirely client/native-owned. No `allowedOrigins` returned here: the
 * FINISH step below re-resolves them fresh from the current config at
 * finish time, same as `finishCaptureAction()`'s own `sourceId`-driven
 * resolution, rather than trusting a value round-tripped through the
 * client in between.
 */
export async function resolveEmbeddedCaptureLoginUrlAction(sourceId: string): Promise<ActionResult<{ loginUrl: string }>> {
  enterProfile(await renderedProfile());
  const raw = readRawConfig();
  const cfg = rawSourceConfigFor(raw.sources, sourceId);
  const platform = getPlatform(sourceId);
  const loginUrl = resolveLoginUrl(sourceId, cfg) ?? platform?.signInUrl ?? platform?.home;
  if (!loginUrl) {
    return actionErr(
      new Error(`gigradar config: no login URL registered for source "${sourceId}" (see src/lib/sources/origins.ts, or set settings.loginUrl).`),
    );
  }
  return actionOk({ loginUrl });
}

/**
 * true-embedded-browser epic, embedded-capture-login-flow story. The
 * packaged-Tauri-app equivalent of `finishCaptureAction()` above. The
 * client has already read the raw session back out of the embedded
 * webview itself (via `readEmbeddedWebviewSession()`, a client-side Tauri
 * IPC call -- there is no server-held browser/captureId for this path at
 * all) and passes it here as a plain argument. Shares
 * `finishCaptureAction()`'s exact config-writing tail (local backend:
 * fold `sessionStatePath` into settings + `saveConfig()` +
 * `revalidatePath`; portunus backend: nothing to persist into
 * config.json) via the same `withSessionStatePath()`/`rawSessionBackendFor()`
 * helpers -- only the capture-completion mechanism (embedded-webview
 * read-back vs. a live Playwright context) differs.
 */
export async function finishEmbeddedCaptureAction(
  sourceId: string,
  rawSession: RawEmbeddedStorageState,
): Promise<ActionResult<{ backend: "local"; path: string } | { backend: "portunus" }>> {
  enterProfile(await renderedProfile());
  forgetPageReadiness();
  const raw = readRawConfig();
  const cfg = rawSourceConfigFor(raw.sources, sourceId);
  const sessionBackend = rawSessionBackendFor(raw.sources, sourceId);
  const allowedOrigins = resolveAllowedOrigins(sourceId, cfg);

  let result: Awaited<ReturnType<typeof finishEmbeddedCapture>>;
  try {
    result = await finishEmbeddedCapture(sourceId, rawSession, sessionBackend, allowedOrigins);
  } catch (e) {
    return actionErr(e);
  }

  if (result.backend === "portunus") {
    return actionOk({ backend: "portunus" });
  }

  const sources = withSessionStatePath(raw.sources, sourceId, result.path);

  const saveResult = saveConfig({ sources });
  if (!saveResult.ok) return actionErr(new Error(saveResult.error));

  revalidatePath("/");
  return actionOk({ backend: "local", path: result.path });
}

/**
 * Wraps `cancelCapture(captureId)`. `cancelCapture()` itself is documented
 * as idempotent and never-throwing (see `session-capture.ts`), but this
 * still goes through the same try/catch + `ActionResult` convention as the
 * other two actions here rather than assuming that guarantee holds forever
 * — a defensive, not redundant, choice.
 *
 * Writes nothing and calls no `revalidatePath()` — cancelling a capture
 * never touches `config.json` or anything else `/config`'s render depends
 * on, by design (see this story's acceptance criteria: "no file is written
 * anywhere").
 */
export async function cancelCaptureAction(captureId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    await cancelCapture(captureId);
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Wraps `checkCaptureReadiness()` (`src/lib/auth/capture-guidance.ts`,
 * oauth-session-capture-v2 epic, llm-capture-readiness-check story) for the
 * Capture Login waiting screen's optional "Check if I'm ready" button.
 * ADVISORY ONLY: this action never calls `finishCapture()` and never
 * mutates anything — no `saveConfig()`/`revalidatePath()` call, same as
 * `cancelCaptureAction()` above. The "I'm done" button remains a fully
 * independent, always-available action regardless of what this returns
 * (see config-client.tsx's `CaptureLoginControl`).
 *
 * The LLM credential is resolved fresh, inside this handler, via
 * `resolveLlmCredential()` (llm-credential-modes epic — supports either a
 * raw Anthropic API key or a long-lived OAuth token, config-selectable).
 * A missing credential returns `MISSING_CREDENTIAL_ERROR` before
 * `getCapturePage()`/`checkCaptureReadiness()` ever run.
 */
export async function checkCaptureReadinessAction(captureId: string, sourceId: string): Promise<ActionResult<CaptureReadiness>> {
  enterProfile(await renderedProfile());
  const credential = resolveLlmCredential();
  if (!credential) {
    return actionErr(new Error(MISSING_CREDENTIAL_ERROR));
  }

  try {
    const page = getCapturePage(captureId);
    const readiness = await checkCaptureReadiness(page, sourceId, credential);
    return actionOk(readiness);
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Wraps `customLlmSource.fetch()` for the "Test extraction now" preview
 * button (llm-custom-sources epic, custom-source-pagination-and-ui story):
 * runs ONE real extraction against the entered URL/hint/auth settings and
 * returns a summary — count + titles — to display before the user commits
 * to saving. Writes NOTHING to `config.json` (same "preview, not a
 * mutation" discipline `extractProfileFromResumeAction()` below already
 * established) — no `saveConfig()`/`revalidatePath()` call of any kind.
 *
 * `sourceId` is threaded through so a successful extraction's derived
 * recipe (custom-source-recipe-caching story) gets cached under the SAME
 * id the user is about to save — the first real scheduled scan after
 * saving then hits the cache immediately, rather than re-deriving. This is
 * a real, intentional side effect (a recipe cache file, not config.json).
 *
 * The LLM credential is resolved fresh, inside this handler, via
 * `resolveLlmCredential()` (both api-key and claude-code-harness modes
 * work — llm-provider-harness epic, custom-llm-source-credential-migration
 * story; this used to be a raw `readEnvVar(PROVIDER_API_KEY_VARS.anthropic)`
 * read, requiring an Anthropic key regardless of the configured credential
 * mode) — same discipline every other LLM-calling action in this file
 * already follows.
 *
 * `allowedOrigins` (a found bug, live-verified against a real
 * browser-session preset in a real installed build): this synthetic
 * preview `SourceConfig` used to never carry it at all, so
 * `resolveAllowedOrigins()` (origins.ts) always rejected ANY preset
 * relying on `settings.allowedOrigins` (every non-hand-written-adapter
 * browser-session source — Indeed, Catalant, Gun.io, Shiny) with "no
 * origin allowlist registered", regardless of what was actually saved.
 */
export async function testCustomSourceExtractionAction(
  sourceId: string,
  url: string,
  hint: string | undefined,
  customAuth: "none" | "browser-session",
  sessionStatePath: string | undefined,
  allowedOrigins?: string[],
): Promise<ActionResult<{ count: number; titles: string[] }>> {
  enterProfile(await renderedProfile());
  const credential = resolveLlmCredential();
  // A public Workday career site is read without an LLM.
  if (!credential && (customAuth === "browser-session" || !workdayBoardFromUrl(url))) {
    return actionErr(new Error(MISSING_CREDENTIAL_ERROR));
  }
  if (!sourceId) {
    return actionErr(new Error("gigradar config: give this custom source a name before testing extraction."));
  }
  if (!url) {
    return actionErr(new Error("gigradar config: enter a URL before testing extraction."));
  }

  const testProfile: Profile = { name: "", roles: [], skills: [], timezone: "UTC" };
  const cfg: SourceConfig = {
    id: sourceId,
    enabled: true,
    kind: "custom-llm",
    settings: {
      url,
      ...(hint && { hint }),
      ...(customAuth === "browser-session" && {
        customAuth,
        ...(sessionStatePath && { sessionStatePath }),
        ...(allowedOrigins && allowedOrigins.length > 0 && { allowedOrigins }),
      }),
    },
  };

  try {
    // A test re-derives: a recipe cached for this id under an earlier url
    // or hint would otherwise answer for the new ones (PANT-3060).
    deleteRecipe(sourceId);
    const gigs = await customLlmSource.fetch(cfg, testProfile, credential);
    return actionOk({ count: gigs.length, titles: gigs.slice(0, 5).map((g) => g.title) });
  } catch (e) {
    return actionErr(e);
  }
}

// ---------------------------------------------------------------------------
// Resume/link ingestion actions (`resume-link-ui` story) — the two new
// Server Actions wiring `env-store.ts` and `profile-ingestion/extract.ts`
// into `/config`'s Profile section. See
// .pHive/epics/profile-overview-ingestion/docs/design-discussion.md §3
// steps 1 and 4.
// ---------------------------------------------------------------------------

/** llm-provider-harness epic: one dedicated .env var per provider — never hardcoded inline at each call site. */
const PROVIDER_API_KEY_VARS = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_API_KEY",
} as const;

/**
 * Thin wrapper around `env-store.ts`'s `setEnvVar()` — the only Server
 * Action in this entire config UI that writes to `.env` instead of
 * `config.json` (called out as such in `config-client.tsx`'s UI copy). Reads
 * the submitted key as a required, non-blank string field named `apiKey`,
 * and which provider's env slot to write via a required `provider` field
 * (llm-provider-harness epic — was Anthropic-only before); a blank/missing/
 * unrecognized submission returns a specific error rather than silently
 * writing an empty value to `.env` or guessing a provider.
 *
 * No `revalidatePath()` call: `/config`'s Server Component render
 * (`page.tsx`) never reads `.env` — only `readRawConfig()`'s `config.json`
 * read — so there is nothing on this page for Next's Full Route Cache to
 * invalidate as a result of this write (same "revalidate only when the
 * page's own read path changed" discipline as `startCaptureAction()` above).
 *
 * This write persists immediately, NOT gated behind the form's Save button
 * — a deliberate divergence from every other Profile field (see this
 * story's `design_decisions`): the API key is a discrete, single-purpose
 * credential-setup action, not part of the profile draft.
 */
export async function setLlmApiKeyAction(formData: FormData): Promise<ActionResult<void>> {
  enterProfile(await renderedProfile());
  const apiKey = formData.get("apiKey");
  if (typeof apiKey !== "string" || apiKey.trim() === "") {
    return actionErr(new Error("gigradar config: an API key is required — enter a value before saving."));
  }
  const provider = formData.get("provider");
  if (provider !== "anthropic" && provider !== "openai" && provider !== "google") {
    return actionErr(new Error("gigradar config: an unrecognized LLM provider was submitted."));
  }
  return setEnvVar(PROVIDER_API_KEY_VARS[provider], apiKey.trim());
}

/**
 * Specific error returned when no LLM credential (API key OR oauth token)
 * is set — llm-credential-modes epic. Used by actions that resolve via
 * `resolveLlmCredential()` (both credential kinds work): `checkCaptureReadinessAction()`
 * and `extractProfileFromResumeAction()` below.
 */
const MISSING_CREDENTIAL_ERROR =
  'gigradar profile ingestion: no Anthropic credential is set. Configure one in the "Anthropic credential" field above and save it, then try again.';

/**
 * Builds `extractProfile()`'s `ExtractProfileInput` from the raw `FormData`
 * the client submits: an optional `resumeFile` upload (native Next.js
 * Server Action file-upload support — no new persistence added here, the
 * uploaded bytes are read into memory for this one call and never written
 * to disk by this function) and an optional `links` textarea value (one URL
 * per line, blank lines dropped).
 *
 * A PDF upload (`type === "application/pdf"`) is passed through as
 * `resumeFile` — `extractProfile()` sends it to Claude as a native PDF
 * document block, never locally text-extracted (see extract.ts). Any other
 * uploaded file type (plain text, or a browser that didn't set a MIME type)
 * is read as UTF-8 text and passed as `resumeText` instead — this matches
 * the story's documented v1 scope (PDF and plain text only; .docx/.doc
 * explicitly not verified, per design-discussion.md §7).
 */
/**
 * `resumeUpload` rides alongside `input` (career-documents epic,
 * persist-resume-on-upload story) — the SAME raw bytes/mediaType
 * `extractProfile()` reads for its one-shot analysis, ALSO handed to
 * `saveResume()` below so a resume upload persists once, not twice.
 * `undefined` when no file was uploaded at all. `fileName` (resume-store-
 * multi-resume-and-tailoring story) is the uploaded file's own name, used
 * as the new `ResumeRecord.label`'s default so a multi-resume list shows
 * something more useful than a bare generated id.
 */
async function buildExtractInput(
  formData: FormData,
): Promise<{ input: ExtractProfileInput; resumeUpload?: { data: Buffer; mediaType: string; fileName?: string } }> {
  const input: ExtractProfileInput = {};
  let resumeUpload: { data: Buffer; mediaType: string; fileName?: string } | undefined;

  const file = formData.get("resumeFile");
  if (file instanceof File && file.size > 0) {
    const buffer = Buffer.from(await file.arrayBuffer());
    if (file.type === "application/pdf") {
      input.resumeFile = { data: buffer, mediaType: "application/pdf" };
      resumeUpload = { data: buffer, mediaType: "application/pdf", fileName: file.name || undefined };
    } else {
      input.resumeText = buffer.toString("utf8");
      resumeUpload = { data: buffer, mediaType: "text/plain", fileName: file.name || undefined };
    }
  }

  const linksRaw = formData.get("links");
  if (typeof linksRaw === "string") {
    const links = linksRaw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "");
    if (links.length > 0) input.links = links;
  }

  return { input, resumeUpload };
}

/** Reads `applyProfile` off the raw (not-yet-validated) config document, as a plain object -- same "tolerant read, empty object if absent/malformed" convention `rawSourceConfigFor()` above uses for `sources`. */
function rawApplyProfile(raw: Record<string, unknown>): Record<string, unknown> {
  return typeof raw.applyProfile === "object" && raw.applyProfile !== null ? { ...(raw.applyProfile as Record<string, unknown>) } : {};
}

/**
 * Wraps `extractProfile()` (`src/lib/profile-ingestion/extract.ts`) for the
 * "Extract from resume/link" button. Accepts a `FormData` file upload
 * (`resumeFile`, PDF or plain text) plus a `links` textarea value, and
 * returns `ActionResult<{roles, skills, warnings, resumeSaved, resumeSaveError?}>`.
 *
 * **The LLM credential is resolved fresh, INSIDE this handler, on every
 * call** — via `env-store.ts`'s `resolveLlmCredential()` (llm-credential-modes
 * epic — supports either a raw Anthropic API key or a long-lived OAuth
 * token, config-selectable), never `process.env` and never a module-scope
 * constant — per this story's non-negotiable requirement
 * (collaborative-review finding, design-discussion.md §3 step 4): the
 * Next.js app's Server Action request path never populates `process.env`
 * from `.env` (only the CLI/cron path, via `loadConfig()`, does that), and a
 * module-scope-resolved credential would go stale (or permanently capture
 * `undefined`) the moment it's set/changed without a server restart.
 * A missing credential short-circuits BEFORE `buildExtractInput()` or
 * `extractProfile()` run at all, returning `MISSING_CREDENTIAL_ERROR` — a
 * specific error naming the "Anthropic credential" field, never a generic
 * Anthropic SDK authentication failure.
 *
 * Per-link fetch/parse failures (including known login-walls) never fail
 * this action as a whole — `extractProfile()` itself collects those into
 * `warnings` and still returns a real (possibly partial) result; only a
 * fully unusable input or a genuine Anthropic API error reaches this
 * function's `catch` and comes back as `{ok:false}`.
 *
 * **career-documents epic, persist-resume-on-upload story; redesigned as
 * keyed/versioned storage by resume-store-multi-resume-and-tailoring**:
 * when a resume file was uploaded, it's now ALSO persisted — `saveResume()`
 * (`resume-store.ts`) writes the real bytes encrypted-at-rest under a
 * freshly generated `resumeId`, and (only when `applyProfile.email` is
 * already set, since `ApplyProfileConfigSchema` requires it) `saveConfig()`
 * APPENDS the new `ResumeRecord` to `applyProfile.resumes` -- every
 * upload adds a NEW stored resume, it never replaces a prior one the way
 * v1's single fixed path did. This is DELIBERATELY independent of the
 * extraction result: `resumeSaved`/`resumeSaveError` report persistence
 * status without ever downgrading a successful extraction to `{ok:false}` —
 * "fetch your stuff into gigradar" happens automatically on upload, but a
 * persistence hiccup (or an as-yet-unset email) never hides the
 * roles/skills the user came here for. When no `applyProfile.email` is set
 * yet, `resumeSaveError` names that specific, actionable fix rather than a
 * raw schema-validation error.
 */
export async function extractProfileFromResumeAction(formData: FormData): Promise<
  ActionResult<{
    roles: string[];
    skills: string[];
    warnings: string[];
    resumeSaved: boolean;
    /** resume-store-multi-resume-and-tailoring story: the FULL newly-created record (not just its id/path) -- config-client.tsx needs `label`/`uploadedAt` too, to fold this straight into `draft.applyProfile.resumes` without a second round-trip read. */
    resume?: ResumeRecord;
    resumeSaveError?: string;
  }>
> {
  enterProfile(await renderedProfile());
  const credential = resolveLlmCredential();
  if (!credential) {
    return actionErr(new Error(MISSING_CREDENTIAL_ERROR));
  }

  try {
    const { input, resumeUpload } = await buildExtractInput(formData);
    const result = await extractProfile(input, credential);

    let resumeSaved = false;
    let resume: ResumeRecord | undefined;
    let resumeSaveError: string | undefined;
    if (resumeUpload) {
      try {
        const newId = newResumeId();
        const saved = saveResume(resumeUpload.data, resumeUpload.mediaType, newId);
        const currentApplyProfile = rawApplyProfile(readRawConfig());
        if (typeof currentApplyProfile.email !== "string" || currentApplyProfile.email.trim() === "") {
          resumeSaveError =
            'The resume file was saved, but linking it to your profile needs an email set first — enter one in "Apply profile" and save, then re-upload to finish linking it.';
        } else {
          const existingResumes = Array.isArray(currentApplyProfile.resumes) ? (currentApplyProfile.resumes as ResumeRecord[]) : [];
          const newRecord: ResumeRecord = {
            id: saved.id,
            label: resumeUpload.fileName?.trim() || `Resume ${existingResumes.length + 1}`,
            path: saved.path,
            uploadedAt: new Date().toISOString(),
          };
          const saveResult = saveConfig({ applyProfile: { ...currentApplyProfile, resumes: [...existingResumes, newRecord] } });
          if (!saveResult.ok) throw new Error(saveResult.error);
          resumeSaved = true;
          resume = newRecord;
          revalidatePath("/");
        }
      } catch (e) {
        resumeSaveError = e instanceof Error ? e.message : String(e);
      }
    }

    return actionOk({ ...result, resumeSaved, resume, resumeSaveError });
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Removes ONE persisted resume by `resumeId`: deletes its on-disk file (via
 * `deleteResume()`, idempotent even if it's already gone) and drops its
 * `ResumeRecord` from `applyProfile.resumes` in config.json -- every OTHER
 * stored resume is left untouched (resume-store-multi-resume-and-tailoring
 * story; v1's single-resume `removeResumeAction()` took no argument since
 * there was only ever one to remove). Falls back to `getResumePath()`'s
 * legacy fixed path when `resumeId` isn't found in `applyProfile.resumes`
 * at all (e.g. a pre-migration install, or a prior upload's file save
 * succeeded but its config-link step didn't, per
 * `extractProfileFromResumeAction()`'s own `resumeSaveError` case above) --
 * this action still cleans up that orphaned file, without touching
 * `applyProfile.resumes` (there's no record referencing it to drop). The
 * logic lives in `removeStoredResume()` (src/lib/documents/resume-ingest.ts),
 * shared with the MCP server's remove_resume; it refuses a resume the
 * resume rules still name.
 */
export async function removeResumeAction(resumeId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    removeStoredResume(resumeId);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  return actionOk(null);
}

/**
 * Read-only trust-status lookup for one `(sourceId, tier)` auto-fire pair
 * (graduated-auto-fire-trust epic), optionally scoped to `groupId`
 * (group-aware-auto-fire-trust story — see `approvedCount()`'s own doc
 * comment in autofire.ts for what scoping actually filters on) — the
 * `/config` Auto-fire section's "Check status" button calls this. Wraps
 * `approvedCount()` (`src/lib/apply/autofire.ts`) directly: a plain SQL
 * read against the real approval history, never mutates anything, no
 * `revalidatePath()` call (the pattern every OTHER action in this file
 * follows after a write — this one is deliberately not a write).
 * `minApprovals`/graduated-or-not is computed client-side against the
 * CURRENT (possibly unsaved) draft form value, not here — this action only
 * reports the one real number it can answer: how many approvals actually
 * exist right now for this pair (and group, if scoped).
 */
export async function getAutoFireApprovedCountAction(sourceId: string, tier: Tier, groupId?: string): Promise<ActionResult<number>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(approvedCount(sourceId, tier, { groupId }));
  } catch (e) {
    return actionErr(e);
  }
}

// ---------------------------------------------------------------------------
// Gmail OAuth connect/disconnect (email-digest-ingestion epic,
// gmail-connect-ui story) — thin wrappers around oauth2.ts/
// oauth-credentials.ts, same {ok,error} + revalidatePath() convention as
// every other write-action in this file.
// ---------------------------------------------------------------------------

/**
 * Resolves the Gmail source's client id via `resolveOAuthClientCredentials()`
 * (throws a specific "not configured yet, see docs/gmail-oauth-setup.md"
 * error, propagated as-is — never rephrased) and builds the real Google
 * authorization URL. Returns the URL for the CLIENT to navigate to via a
 * real top-level `window.location.href` assignment — Google's consent
 * screen can't render inside a Server Action's response, so this can never
 * be a redirect performed server-side.
 *
 * No `revalidatePath()`: building an authorization URL creates no
 * persisted state (the pending-authorization entry lives in oauth2.ts's
 * in-memory map) — same reasoning `startCaptureAction()` already
 * documents for its own identical case.
 */
export async function startGmailOAuthAction(sourceId: string): Promise<ActionResult<{ authorizationUrl: string }>> {
  enterProfile(await renderedProfile());
  try {
    const { clientId } = resolveOAuthClientCredentials(sourceId, GMAIL_PROVIDER);
    // Read-only, unless this mailbox's owner turned receipt filing on (#295).
    const provider = gmailProviderFor(rawSourceConfigFor(readRawConfig().sources, sourceId));
    await openSignInAddress();
    const { url } = buildAuthorizationUrl(provider, sourceId, clientId);
    return actionOk({ authorizationUrl: url });
  } catch (e) {
    return actionErr(e);
  }
}

export async function startGmailSendOAuthAction(sourceId: string): Promise<ActionResult<{ authorizationUrl: string }>> {
  enterProfile(await renderedProfile());
  try {
    const { sources } = readRawConfig();
    if (!Array.isArray(sources) || !sources.some((source) => source?.id === sourceId && source?.kind === "gmail-digest")) {
      throw new Error("Select a Gmail mailbox.");
    }
    const { clientId } = resolveOAuthClientCredentials(sourceId, GMAIL_SEND_PROVIDER);
    await openSignInAddress();
    const { url } = buildAuthorizationUrl(GMAIL_SEND_PROVIDER, sourceId, clientId);
    return actionOk({ authorizationUrl: url });
  } catch (e) {
    return actionErr(e);
  }
}

export async function disconnectGmailSendAction(sourceId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const source = rawSourceConfigFor(readRawConfig().sources, sourceId);
    await deleteTokenSet(GMAIL_SEND_PROVIDER, sourceId, sessionBackendFrom(source));
    revalidatePath("/");
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Deletes the source's stored Gmail token set via whichever backend its
 * `settings.sessionBackend` configures (`rawSourceConfigFor()` above,
 * reused — same "find by id" scan `startCaptureAction()`'s origins
 * fallback already uses). `deleteTokenSet()` is documented as idempotent/
 * never-throwing for an already-disconnected source, but the whole action
 * still follows this file's universal try/catch + `actionErr(e)` shape.
 */
export async function disconnectGmailAction(sourceId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const raw = readRawConfig();
    const sc = rawSourceConfigFor(raw.sources, sourceId);
    const backend = sessionBackendFrom(sc);
    await deleteTokenSet(GMAIL_SEND_PROVIDER, sourceId, backend);
    await deleteTokenSet(GMAIL_PROVIDER, sourceId, backend);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  return actionOk(null);
}

// ---------------------------------------------------------------------------
// Gmail OAuth REUSE across sources (product-review-followups epic,
// gmail-oauth-reuse-via-portunus story). Owner's own words: "the gmail
// oauth SHOULD be able to be re-used across the board... that should be an
// easy option to just assign it." Today's storage is keyed per (provider,
// sourceId) -- see oauth2.ts's portunusSite()/localTokenPath() -- so every
// gmail-digest source independently repeats the FULL Google consent
// screen, even when they're really all the same Google account already
// connected elsewhere. Rather than re-keying storage by account (a bigger,
// riskier change than this story needs), "assign" copies the already-
// stored token set from one already-connected source onto a new one --
// pragmatically the same outcome ("this source now uses that account"),
// without touching oauth2.ts's existing per-sourceId storage scheme at all.
//
// Scoped to gmail-digest sources specifically, the ONLY real consumer of
// GMAIL_PROVIDER today, per oauth2.ts's own header comment ("Gmail is the
// first concrete OAuthProvider, not the only one this module is built to
// support") -- if a second Google-OAuth-consuming feature appears later,
// generalize this to listConnectedOAuthSourcesAction(provider) rather than
// duplicating it, but there is exactly one consumer to generalize FROM
// today, so this stays Gmail-specific for now (no speculative design).
// ---------------------------------------------------------------------------

export interface ConnectedGmailSource {
  sourceId: string;
}

/**
 * Every OTHER gmail-digest source (never `excludeSourceId` itself -- the
 * row asking "what can I assign FROM" never offers to assign from its own,
 * possibly-not-yet-connected, self) that currently has a valid stored
 * token, checked via `loadTokenSet()` itself (not just "a file/secret
 * exists") -- so a source whose token got deleted out-of-band, or whose
 * stored value fails `isOAuthTokenSetShape()`, is correctly excluded, not
 * offered as a source to copy a broken connection FROM.
 */
export async function listConnectedGmailSourcesAction(excludeSourceId: string): Promise<ActionResult<ConnectedGmailSource[]>> {
  enterProfile(await renderedProfile());
  try {
    const raw = readRawConfig();
    const sources = Array.isArray(raw.sources) ? raw.sources : [];
    const connected: ConnectedGmailSource[] = [];
    for (const entry of sources) {
      if (typeof entry !== "object" || entry === null) continue;
      const sc = entry as Record<string, unknown>;
      if (sc.kind !== "gmail-digest" || typeof sc.id !== "string" || sc.id === excludeSourceId) continue;
      const sourceId = sc.id;
      try {
        await loadTokenSet(GMAIL_PROVIDER, sourceId, sessionBackendFrom(rawSourceConfigFor(sources, sourceId)));
        connected.push({ sourceId });
      } catch {
        // Not connected (or its stored token is gone/malformed) -- not an
        // option to assign FROM. Not an error for this action as a whole.
      }
    }
    return actionOk(connected);
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Copies `fromSourceId`'s already-stored, already-valid Gmail token set
 * onto `toSourceId` -- no new Google consent screen, no new top-level
 * navigation. Writes via `toSourceId`'s OWN configured backend
 * (`sessionBackendFrom()`), not necessarily the same backend `fromSourceId`
 * happens to use -- each source's local-vs-Portunus choice is independent,
 * set via the same Settings editor every other per-source setting uses.
 */
export async function assignGmailConnectionAction(fromSourceId: string, toSourceId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const raw = readRawConfig();
    const sources = Array.isArray(raw.sources) ? raw.sources : [];
    const fromBackend = sessionBackendFrom(rawSourceConfigFor(sources, fromSourceId));
    const tokenSet = await loadTokenSet(GMAIL_PROVIDER, fromSourceId, fromBackend);

    const toBackend = sessionBackendFrom(rawSourceConfigFor(sources, toSourceId));
    await storeTokenSet(GMAIL_PROVIDER, toSourceId, tokenSet, toBackend);
  } catch (e) {
    return actionErr(e);
  }
  revalidatePath("/");
  return actionOk(null);
}

// ---------------------------------------------------------------------------
// Shared Google connection (oauth-session-capture-v2 epic,
// google-sso-session-persistence story) — a ONE-TIME, cookie-based capture
// of the human's real Google sign-in (via the SAME session-capture.ts
// mechanism every other source's "Capture login" already uses, just
// pointed at accounts.google.com instead of a target source, and scoped
// to GOOGLE_SSO_ORIGINS instead of a source's own allowlist), persisted
// via the already-built Portunus session backend under site="google".
// startCaptureAction() above reads it back and seeds it into any
// SOURCES_OFFERING_GOOGLE_SSO source's own fresh capture. Deliberately NOT
// the same mechanism as the Gmail OAuth token-set connection above — this
// is real browser cookies from a real headed-Chrome login, not an OAuth2
// token exchange, because there is no OAuth client for "generic Google
// SSO passthrough," only for the specific Gmail-API scopes gmail-digest
// needs.
// ---------------------------------------------------------------------------

/**
 * Wraps `startCapture("google", GOOGLE_SSO_LOGIN_URL, GOOGLE_SSO_ORIGINS)` —
 * same shape as `startCaptureAction()` above, just with a fixed sourceId/
 * loginUrl/allowlist rather than resolving them from a configured source
 * (Google isn't a configured source; there's nothing to look up).
 */
export async function startGoogleCaptureAction(): Promise<ActionResult<{ captureId: string }>> {
  enterProfile(await renderedProfile());
  if (!portunusSwitchedOn()) return actionErr(new Error(GOOGLE_NEEDS_PORTUNUS));
  try {
    const { captureId } = await startCapture("google", GOOGLE_SSO_LOGIN_URL, [...GOOGLE_SSO_ORIGINS]);
    return actionOk({ captureId });
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Wraps `finishCapture(captureId, "portunus")` — ALWAYS Portunus, never
 * local: a shared Google identity has no single owning source's
 * `settings.sessionBackend` to read a backend choice from (unlike
 * `finishCaptureAction()` above), and Portunus is what this story's own
 * design already settled on as the storage choice (see that story's
 * `RECOMMENDED PRIMARY MECHANISM`, step b). Requires Portunus to be
 * available — surfaces `finishCapture()`'s own error verbatim if it isn't,
 * never a silent local-file fallback (that would defeat the entire point:
 * `startCaptureAction()`'s own Google-connection seed lookup only ever
 * checks Portunus).
 */
export async function finishGoogleCaptureAction(captureId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  forgetPageReadiness();
  if (!portunusSwitchedOn()) return actionErr(new Error(GOOGLE_NEEDS_PORTUNUS));
  try {
    await finishCapture(captureId, "portunus");
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

/** The shared Google connection lives only in Portunus, so it needs the plugin on (PANT-3931). */
const GOOGLE_NEEDS_PORTUNUS = "The Google connection is kept in Portunus. Switch the Portunus plugin on in Settings → Plugins to use it.";

/** Wraps `cancelCapture(captureId)` for the Google connection flow — byte-identical semantics to `cancelCaptureAction()` above. */
export async function cancelGoogleCaptureAction(captureId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    await cancelCapture(captureId);
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * Whether a Google connection is currently saved in Portunus — read via
 * the SAME `readSessionViaPortunus()` call `startCaptureAction()` above
 * makes when seeding a new capture, so this status always reflects exactly
 * what that seed lookup would find. Tolerant: "not found" (or Portunus
 * unavailable) resolves to `{connected: false}`, never an error — this is
 * a status read for a UI badge, not a capability check that should block
 * anything.
 */
export async function getGoogleConnectionStatusAction(): Promise<ActionResult<{ connected: boolean; portunusOn: boolean }>> {
  enterProfile(await renderedProfile());
  // The Portunus plugin switched off (PANT-3931) is a real off: no read, and the page hides the Google block.
  if (!portunusSwitchedOn()) return actionOk({ connected: false, portunusOn: false });
  try {
    await readSessionViaPortunus("google", portunusAccountFor());
    return actionOk({ connected: true, portunusOn: true });
  } catch {
    return actionOk({ connected: false, portunusOn: true });
  }
}
