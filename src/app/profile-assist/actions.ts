"use server";

// profile-assist epic, profile-assist-persistent-session-manual-mode
// story. Thin Server Action wrappers around assist-session.ts/
// profile-suggest.ts, reusing this app's established conventions exactly:
// the shared ActionResult<T> shape (actionOk()/actionErr()), and the
// Anthropic API key resolved FRESH inside the handler via env-store.ts's
// readEnvVar() (never process.env, never a module-scope constant) — same
// discipline extractProfileFromResumeAction (src/app/config/actions.ts)
// already establishes, for the same reason: this app's Server Action
// request path never populates process.env from .env itself.
import type { Page } from "playwright";
import { actionErr, actionOk } from "@/lib/actions/result";
import type { StorageState } from "@/lib/auth/browser-session";
import {
  endAssistSession,
  getAssistSessionInfo,
  getAssistSessionPage,
  resolveAssistSessionContext,
  startAssistSession,
  type AssistMode,
} from "@/lib/auth/assist-session";
import { sessionBackendFrom } from "@/lib/auth/session-backend";
import { resolveLlmCredential } from "@/lib/config/env-store";
import { ConfigSchema } from "@/lib/config/schema";
import { getGig } from "@/lib/store";
import { readRawConfig } from "@/lib/config/save";
import { suggestProfileFields, type FieldSuggestion } from "@/lib/apply/profile-suggest";
import {
  advanceLoopTurn,
  answerHuman,
  clearLoop,
  playwrightAssistPageDriver,
  provideActionOutcome,
  provideSnapshot,
  provideVisualSnapshot,
  resolveApproval,
  type LoopEvent,
} from "@/lib/apply/profile-assist-loop";
import type { ActionResult } from "@/lib/actions/result";
import type { LlmCredential } from "@/lib/config/env-store";
import type { ApplyProfileConfig, Profile } from "@/lib/types";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

const MISSING_API_KEY_ERROR =
  "No Anthropic API key configured — set one in Config before starting an assisted session.";

/**
 * Finds `sourceId`'s RAW (possibly "env:VAR_NAME") sessionStatePath setting
 * from config.json — reads via readRawConfig(), never loadConfig(), same
 * "raw everywhere except the actual pipeline resolve step" rule this
 * codebase holds everywhere else (see CLAUDE.md's Secret handling
 * section). The raw value is handed to startAssistSession(), which
 * resolves it internally via resolveEnvString() — mirroring how every
 * browser-session-auth adapter already passes its own raw
 * storageStatePathSetting into withBrowserSession() the same way.
 */
function rawSourceSettingsFor(sourceId: string): Record<string, unknown> | undefined {
  const raw = readRawConfig();
  const sources = Array.isArray(raw.sources) ? raw.sources : [];
  const entry = sources.find(
    (s): s is Record<string, unknown> => typeof s === "object" && s !== null && (s as Record<string, unknown>).id === sourceId,
  );
  return entry && typeof entry.settings === "object" && entry.settings !== null ? (entry.settings as Record<string, unknown>) : undefined;
}

/**
 * Finds `sourceId`'s RAW (possibly "env:VAR_NAME") sessionStatePath setting
 * from config.json — reads via readRawConfig(), never loadConfig(), same
 * "raw everywhere except the actual pipeline resolve step" rule this
 * codebase holds everywhere else (see CLAUDE.md's Secret handling
 * section). The raw value is handed to startAssistSession(), which
 * resolves it internally via resolveEnvString() — mirroring how every
 * browser-session-auth adapter already passes its own raw
 * storageStatePathSetting into withBrowserSession() the same way.
 */
function rawSessionStatePathFor(sourceId: string): string | undefined {
  const value = rawSourceSettingsFor(sourceId)?.sessionStatePath;
  return typeof value === "string" ? value : undefined;
}

function resolveListingUrl(sourceId: string, gigKey: string | undefined): string | undefined {
  if (!gigKey) return undefined;
  const gig = getGig(gigKey);
  if (!gig || gig.sourceId !== sourceId) {
    throw new Error("Choose a tracked listing from the selected source.");
  }
  return gig.url;
}

export async function startAssistSessionAction(
  sourceId: string,
  mode: AssistMode,
  gigKey?: string,
): Promise<ActionResult<{ sessionId: string }>> {
  enterProfile(await renderedProfile());
  const cfg = { id: sourceId, enabled: true, settings: rawSourceSettingsFor(sourceId) ?? {} };
  const sessionBackend = sessionBackendFrom(cfg);

  const sessionStatePathSetting = sessionBackend === "local" ? rawSessionStatePathFor(sourceId) : undefined;
  if (sessionBackend === "local" && !sessionStatePathSetting) {
    return actionErr(
      new Error(`gigradar profile-assist: source "${sourceId}" is missing settings.sessionStatePath — capture a login for it first.`),
    );
  }

  try {
    if (gigKey && mode !== "manual") throw new Error("Listing sessions use manual mode.");
    const listingUrl = resolveListingUrl(sourceId, gigKey);
    const { sessionId } = await startAssistSession(sourceId, mode, sessionStatePathSetting, sessionBackend, cfg, listingUrl);
    return actionOk({ sessionId });
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * true-embedded-browser epic, embedded-guided-apply-assist story. The
 * packaged-Tauri-app, MANUAL-mode equivalent of `startAssistSessionAction()`
 * above -- but never spawns a browser (Playwright/real Chrome) at all.
 * Resolves the exact same profileUrl + origin-scoped storageState via
 * assist-session.ts's shared `resolveAssistSessionContext()` (zero
 * behavior change to the existing real-chrome path, which still calls it
 * internally) and hands both back to the client, which shows the
 * embedded pane itself (a client-side Tauri IPC call) and seeds it via
 * `setEmbeddedWebviewCookies()` -- there is no server-held browser/
 * session for this path, unlike the real-chrome flow's `sessionId`.
 *
 * Manual mode only: guided/full-auto still use the real-chrome flow
 * above until embedded-automation-bridge's find/click/type backend is
 * wired into their own `clickSessionAtAction()`/`typeIntoSessionAction()`
 * call sites (a separate, later change) -- see this story's own
 * design_decisions for why guided/full-auto are deliberately out of
 * scope here.
 */
export async function resolveEmbeddedAssistSessionAction(
  sourceId: string,
  gigKey?: string,
): Promise<ActionResult<{ profileUrl: string; storageState: StorageState }>> {
  enterProfile(await renderedProfile());
  const cfg = { id: sourceId, enabled: true, settings: rawSourceSettingsFor(sourceId) ?? {} };
  const sessionBackend = sessionBackendFrom(cfg);

  const sessionStatePathSetting = sessionBackend === "local" ? rawSessionStatePathFor(sourceId) : undefined;
  if (sessionBackend === "local" && !sessionStatePathSetting) {
    return actionErr(
      new Error(`gigradar profile-assist: source "${sourceId}" is missing settings.sessionStatePath — capture a login for it first.`),
    );
  }

  try {
    const listingUrl = resolveListingUrl(sourceId, gigKey);
    const { profileUrl, scopedStorageState } = await resolveAssistSessionContext(sourceId, sessionStatePathSetting, sessionBackend, cfg, listingUrl);
    return actionOk({ profileUrl, storageState: scopedStorageState });
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * No revalidatePath() call: ending a session only closes in-memory
 * Playwright state, same reasoning startCaptureAction's own doc comment
 * gives for why it also skips revalidation — nothing on disk that a
 * Server Component render reads has changed.
 *
 * clearLoop() (profile-assist-guided-mode story) runs unconditionally
 * BEFORE endAssistSession() — a session ending is the natural end of its
 * loop's lifetime too (a Guided/Full-auto session's tool-use conversation
 * has no meaning once the browser it was acting on is gone), and clearing
 * it first means an unexpected endAssistSession() failure still leaves no
 * orphaned loop state.
 */
export async function endAssistSessionAction(sessionId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  clearLoop(sessionId);
  try {
    await endAssistSession(sessionId);
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

function readProfileAndApplyProfile(): { profile: Profile; applyProfile: ApplyProfileConfig } | { error: string } {
  const raw = readRawConfig();
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: "gigradar profile-assist: config.json is missing or invalid — configure your profile in Config first." };
  }
  if (!parsed.data.applyProfile) {
    return { error: "gigradar profile-assist: no apply profile configured — fill in the Apply profile section in Config first." };
  }
  return { profile: parsed.data.profile, applyProfile: parsed.data.applyProfile };
}

export async function suggestProfileFieldsAction(sessionId: string): Promise<ActionResult<FieldSuggestion[]>> {
  enterProfile(await renderedProfile());
  const credential = resolveLlmCredential();
  if (!credential) {
    return actionErr(new Error(MISSING_API_KEY_ERROR));
  }

  const profileData = readProfileAndApplyProfile();
  if ("error" in profileData) {
    return actionErr(new Error(profileData.error));
  }

  try {
    const page = getAssistSessionPage(sessionId);
    const snapshot = await page.locator("body").ariaSnapshot({ mode: "ai" });
    const suggestions = await suggestProfileFields(snapshot, profileData.profile, profileData.applyProfile, credential);
    return actionOk(suggestions);
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * embedded-guided-apply-assist story. The embedded-pane equivalent of
 * suggestProfileFieldsAction() above -- there is no server-held
 * Playwright `Page` for this path (same constraint the guided/full-auto
 * loop's own `driver: null` branch documents), so the CLIENT takes the
 * snapshot itself (`snapshotEmbeddedWebview()`, a client-side
 * `embedded_webview_eval()` call) and hands it here. Reuses
 * `suggestProfileFields()` completely unmodified -- that function has no
 * page/driver dependency at all since its own refactor, which is exactly
 * what makes this a thin wrapper rather than a second implementation.
 */
export async function suggestEmbeddedProfileFieldsAction(snapshot: string): Promise<ActionResult<FieldSuggestion[]>> {
  enterProfile(await renderedProfile());
  const credential = resolveLlmCredential();
  if (!credential) {
    return actionErr(new Error(MISSING_API_KEY_ERROR));
  }

  const profileData = readProfileAndApplyProfile();
  if ("error" in profileData) {
    return actionErr(new Error(profileData.error));
  }

  try {
    const suggestions = await suggestProfileFields(snapshot, profileData.profile, profileData.applyProfile, credential);
    return actionOk(suggestions);
  } catch (e) {
    return actionErr(e);
  }
}

// ---------------------------------------------------------------------------
// Guided/Full-auto tool-use loop actions (profile-assist-guided-mode story)
// — thin wrappers around profile-assist-loop.ts, resolving the same
// credential/profile/applyProfile/page every advanceLoopTurnAction() call
// needs via readAssistLoopInputs() below, mirroring suggestProfileFieldsAction's
// own resolution above rather than a third, duplicated version of it.
// ---------------------------------------------------------------------------

function readAssistLoopInputs(
  sessionId: string,
):
  | { credential: LlmCredential; profile: Profile; applyProfile: ApplyProfileConfig; mode: "guided" | "full-auto" }
  | { error: string } {
  const credential = resolveLlmCredential();
  if (!credential) return { error: MISSING_API_KEY_ERROR };

  const info = getAssistSessionInfo(sessionId);
  if (!info) return { error: `gigradar profile-assist: session not found or expired (id "${sessionId}").` };
  if (info.mode !== "guided" && info.mode !== "full-auto") {
    return { error: `gigradar profile-assist: session "${sessionId}" is not in a tool-use mode (mode: "${info.mode}").` };
  }

  const profileData = readProfileAndApplyProfile();
  if ("error" in profileData) return { error: profileData.error };

  return { credential, profile: profileData.profile, applyProfile: profileData.applyProfile, mode: info.mode };
}

export async function advanceLoopTurnAction(sessionId: string): Promise<ActionResult<LoopEvent>> {
  enterProfile(await renderedProfile());
  const inputs = readAssistLoopInputs(sessionId);
  if ("error" in inputs) return actionErr(new Error(inputs.error));

  try {
    const page = getAssistSessionPage(sessionId);
    const event = await advanceLoopTurn(sessionId, playwrightAssistPageDriver(page), inputs.mode, inputs.profile, inputs.applyProfile, inputs.credential);
    return actionOk(event);
  } catch (e) {
    return actionErr(e);
  }
}

export async function resolveApprovalAction(
  sessionId: string,
  approve: boolean,
  editedValue?: string,
): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    const page = getAssistSessionPage(sessionId);
    await resolveApproval(sessionId, playwrightAssistPageDriver(page), approve, editedValue);
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

export async function answerHumanAction(sessionId: string, answer: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  try {
    answerHuman(sessionId, answer);
    return actionOk(null);
  } catch (e) {
    return actionErr(e);
  }
}

// ---------------------------------------------------------------------------
// true-embedded-browser epic, embedded-automation-bridge wiring into
// guided/full-auto profile-assist. There is no server-held assist
// "session" at all for this path (unlike the real-chrome flow's
// assist-session.ts registry, which holds a live Playwright
// Browser/Context/Page) -- the client generates its OWN sessionId
// (crypto.randomUUID()) and passes `mode` explicitly on every call, since
// profile-assist-loop.ts's own advanceLoopTurn()/resolveApproval() already
// take both as direct parameters rather than looking them up from a
// registry. Mirrors resolveEmbeddedAssistSessionAction()'s own
// "no browser needed" pattern from the manual-mode story.
// ---------------------------------------------------------------------------

/**
 * Advances the embedded-pane loop by one turn (driver: null -- see
 * advanceLoopTurn()'s own doc comment). Returns `need_snapshot`/
 * `need_execution` instead of fulfilling read()/full-auto click-fill
 * inline; the client completes those via
 * provideEmbeddedSnapshotAction()/provideEmbeddedActionOutcomeAction()
 * below.
 */
export async function decideEmbeddedLoopTurnAction(
  sessionId: string,
  mode: "guided" | "full-auto",
  backend: "dom" | "vision" = "dom",
): Promise<ActionResult<LoopEvent>> {
  enterProfile(await renderedProfile());
  const credential = resolveLlmCredential();
  if (!credential) return actionErr(new Error(MISSING_API_KEY_ERROR));
  const profileData = readProfileAndApplyProfile();
  if ("error" in profileData) return actionErr(new Error(profileData.error));

  try {
    const event = await advanceLoopTurn(sessionId, null, mode, profileData.profile, profileData.applyProfile, credential, backend);
    return actionOk(event);
  } catch (e) {
    return actionErr(e);
  }
}

/** Completes a `need_snapshot` turn -- the client has already read a fresh embedded-pane snapshot (snapshotEmbeddedWebview(), a client-side Tauri IPC call) and hands it back here. */
export async function provideEmbeddedSnapshotAction(sessionId: string, snapshot: string): Promise<ActionResult<LoopEvent>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(provideSnapshot(sessionId, snapshot));
  } catch (e) {
    return actionErr(e);
  }
}

/** embedded-vision-automation-mode story. The visual counterpart to provideEmbeddedSnapshotAction() -- completes a `need_visual_snapshot` turn with a screenshot (captureEmbeddedVisionScreenshot(), a client-side Tauri IPC call) instead of an ARIA snapshot. */
export async function provideEmbeddedVisualSnapshotAction(sessionId: string, imageDataUrl: string): Promise<ActionResult<LoopEvent>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(provideVisualSnapshot(sessionId, imageDataUrl));
  } catch (e) {
    return actionErr(e);
  }
}

/** Completes a `need_execution` turn (full-auto mode) -- the client has already executed the click/fill against the embedded pane and reports the real outcome string back here. */
export async function provideEmbeddedActionOutcomeAction(sessionId: string, outcome: string): Promise<ActionResult<LoopEvent>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(provideActionOutcome(sessionId, outcome));
  } catch (e) {
    return actionErr(e);
  }
}

/**
 * The embedded-pane equivalent of resolveApprovalAction() (Guided mode).
 * On approval, resolveApproval(sessionId, null, ...) does NOT execute
 * anything itself -- it returns `{needsExecution: {tool, ref, value}}`,
 * which this action passes straight through so the client can execute
 * the click/fill against the embedded pane and then call
 * provideEmbeddedActionOutcomeAction(). On rejection, `needsExecution` is
 * absent -- nothing further for the client to do.
 */
export async function resolveEmbeddedApprovalAction(
  sessionId: string,
  approve: boolean,
  editedValue?: string,
): Promise<
  ActionResult<{
    needsExecution?: { tool: "click" | "fill"; ref: string; value?: string } | { tool: "click_at" | "fill_at"; x: number; y: number; value?: string };
  }>
> {
  enterProfile(await renderedProfile());
  try {
    const result = await resolveApproval(sessionId, null, approve, editedValue);
    return actionOk(result ?? {});
  } catch (e) {
    return actionErr(e);
  }
}

/** Ends an embedded-pane guided/full-auto loop -- clears its history (clearLoop(), the same function the real-chrome path's endAssistSessionAction() already calls). No browser/session resource to close for this path at all. */
export async function endEmbeddedLoopSessionAction(sessionId: string): Promise<ActionResult<null>> {
  enterProfile(await renderedProfile());
  clearLoop(sessionId);
  return actionOk(null);
}

// ---------------------------------------------------------------------------
// embedded-profile-assist epic, embedded-view-readonly story -- a read-only
// live view of the session's page for the /profile-assist UI's "Embedded"
// view, deliberately decoupled from profile-assist-loop.ts's own ARIA-
// snapshot-based reading (that stays unchanged; this is purely for the
// human's benefit). Same JPEG-quality-70/data-URL shape agent-chat-loop.ts's
// take_screenshot tool already established for a screenshot rendered inline
// in this app's own UI, just JPEG instead of PNG here (profile-assist's
// pane refreshes far more often than a one-off chat screenshot, so the
// smaller payload matters more).
// ---------------------------------------------------------------------------

export async function getSessionScreenshotAction(sessionId: string): Promise<ActionResult<{ dataUrl: string }>> {
  enterProfile(await renderedProfile());
  try {
    const page = getAssistSessionPage(sessionId);
    const screenshot = await page.screenshot({ type: "jpeg", quality: 70 });
    return actionOk({ dataUrl: `data:image/jpeg;base64,${screenshot.toString("base64")}` });
  } catch (e) {
    return actionErr(e);
  }
}

// ---------------------------------------------------------------------------
// embedded-browser-and-guided-session epic, embedded-view-interactive story
// (this epic's real-world scope is `.pHive/epics/embedded-profile-assist`'s
// own already-designed Slice 2 story --
// stories/embedded-view-interactive.yaml -- built here, not redesigned).
// Makes the embedded pane genuinely interactive: a human can click/type
// directly into the real held Page without ever touching the separate
// native window. Both return a fresh screenshot in the SAME response
// (design-discussion.md's "one round trip, not two" reasoning) so the
// client never needs a second call just to see the result of its own
// action.
// ---------------------------------------------------------------------------

async function screenshotDataUrl(page: Page): Promise<string> {
  const screenshot = await page.screenshot({ type: "jpeg", quality: 70 });
  return `data:image/jpeg;base64,${screenshot.toString("base64")}`;
}

/**
 * `xRatio`/`yRatio` are in [0, 1] -- the client computes them as
 * offsetX/offsetY divided by the rendered `<img>`'s clientWidth/
 * clientHeight, so this is independent of actual display size. Translated
 * back to real page pixels via the held Page's own `viewportSize()` before
 * calling `page.mouse.click()` -- Playwright's own input API, already
 * available on the held Page, no raw CDP needed.
 */
export async function clickSessionAtAction(sessionId: string, xRatio: number, yRatio: number): Promise<ActionResult<{ dataUrl: string }>> {
  enterProfile(await renderedProfile());
  try {
    const page = getAssistSessionPage(sessionId);
    const viewport = page.viewportSize();
    if (!viewport) {
      return actionErr(new Error("gigradar profile-assist: the session's page has no viewport size to translate the click against."));
    }
    await page.mouse.click(xRatio * viewport.width, yRatio * viewport.height);
    return actionOk({ dataUrl: await screenshotDataUrl(page) });
  } catch (e) {
    return actionErr(e);
  }
}

/** Types into whatever element currently has focus on the real page — matches normal keyboard-typing semantics (the human is expected to click a field first, same as using a real browser). */
export async function typeIntoSessionAction(sessionId: string, text: string): Promise<ActionResult<{ dataUrl: string }>> {
  enterProfile(await renderedProfile());
  try {
    const page = getAssistSessionPage(sessionId);
    await page.keyboard.type(text);
    return actionOk({ dataUrl: await screenshotDataUrl(page) });
  } catch (e) {
    return actionErr(e);
  }
}
