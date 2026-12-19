"use client";

// profile-assist epic. Manual tab: profile-assist-persistent-session-
// manual-mode story. Guided tab: profile-assist-guided-mode story — the
// tool-use loop is entirely server-side (profile-assist-loop.ts); this
// component's job is just to keep calling advanceLoopTurnAction() while
// events don't need a human, and stop (surfacing the right control) the
// moment one does (a pending approval or an ask_human question). Full-auto
// tab is disabled — profile-assist-full-auto-mode story, not yet shipped.
import { useRef, useState, type MouseEvent } from "react";
import {
  advanceLoopTurnAction,
  answerHumanAction,
  clickSessionAtAction,
  decideEmbeddedLoopTurnAction,
  endAssistSessionAction,
  endEmbeddedLoopSessionAction,
  getSessionScreenshotAction,
  provideEmbeddedActionOutcomeAction,
  provideEmbeddedSnapshotAction,
  provideEmbeddedVisualSnapshotAction,
  resolveApprovalAction,
  resolveEmbeddedApprovalAction,
  resolveEmbeddedAssistSessionAction,
  startAssistSessionAction,
  suggestEmbeddedProfileFieldsAction,
  suggestProfileFieldsAction,
  typeIntoSessionAction,
} from "./actions";
import type { FieldSuggestion } from "@/lib/apply/profile-suggest";
import type { LoopEvent } from "@/lib/apply/profile-assist-loop";
import { isTauri } from "@/lib/is-tauri";
import {
  beginEmbeddedVisionSession,
  captureEmbeddedVisionScreenshot,
  clickEmbeddedElementByRef,
  clickEmbeddedVisionPoint,
  closeEmbeddedWebview,
  endEmbeddedVisionSession,
  fillEmbeddedElementByRef,
  setEmbeddedWebviewCookies,
  showEmbeddedWebview,
  snapshotEmbeddedWebview,
  typeEmbeddedVisionText,
} from "@/lib/tauri/embedded-webview";

type Tab = "manual" | "guided" | "full-auto";

const TABS: { id: Tab; label: string; enabled: boolean }[] = [
  { id: "manual", label: "Manual", enabled: true },
  { id: "guided", label: "Guided", enabled: true },
  { id: "full-auto", label: "Full auto", enabled: true },
];

type SessionState =
  | { status: "idle" }
  | { status: "starting" }
  // `isEmbedded`: true for the packaged-Tauri-app's real embedded pane
  // (guided/full-auto driven via decideEmbeddedLoopTurnAction()'s own
  // split protocol -- no server-held Playwright session at all, sessionId
  // is a plain client-generated crypto.randomUUID()), false for the
  // existing real-chrome flow (advanceLoopTurnAction(), sessionId comes
  // from startAssistSessionAction()). Never set for manual mode, which
  // has its own separate EmbeddedManualAssist component and state.
  // `backend`: embedded-vision-automation-mode story -- which automation
  // backend an EMBEDDED session is using ("dom" is the always-on default
  // for the real-chrome path too, kept here just so isEmbedded sessions
  // have a single source of truth instead of a second piece of state).
  | { status: "active"; sessionId: string; isEmbedded: boolean; backend: "dom" | "vision" }
  | { status: "ending" }
  | { status: "error"; message: string };

type SuggestState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; suggestions: FieldSuggestion[] }
  | { status: "error"; message: string };

/** One rendered line in the Guided transcript — a thin display-only wrapper around LoopEvent, plus the "advancing" spinner state and the eventual human answer/approval outcome folded in after the fact. */
type TranscriptItem =
  | { kind: "advancing" }
  | { kind: "event"; event: LoopEvent; resolvedApproval?: "approved" | "rejected"; humanAnswer?: string }
  | { kind: "error"; message: string };

function tabButtonClass(active: boolean, enabled: boolean): string {
  return [
    "rounded-md border px-3 py-1.5 text-sm font-medium transition-colors",
    !enabled
      ? "cursor-not-allowed border-theme-surface-border bg-theme-surface-raised text-theme-text-dim"
      : active
        ? "border-brand-accent bg-brand-accent/10 text-theme-text"
        : "border-theme-surface-border-strong bg-theme-surface text-theme-text hover:bg-theme-surface-raised",
  ].join(" ");
}

function TranscriptLine({ item }: { item: TranscriptItem }) {
  if (item.kind === "advancing") {
    return <p className="text-xs text-theme-text-dim">Thinking…</p>;
  }
  if (item.kind === "error") {
    return (
      <p role="alert" className="text-xs text-theme-tier-red">
        {item.message}
      </p>
    );
  }

  const { event } = item;
  if (event.type === "read") {
    return <p className="text-xs text-theme-text-dim">Looked at the page.</p>;
  }
  if (event.type === "read_visual") {
    return <p className="text-xs text-theme-text-dim">Looked at a screenshot of the page.</p>;
  }
  if (event.type === "click" || event.type === "fill") {
    const verb = event.type === "click" ? "Clicked" : `Filled "${event.value}" into`;
    const status =
      item.resolvedApproval === "rejected"
        ? " (rejected by you)"
        : event.pending
          ? " (awaiting your approval)"
          : "";
    return (
      <p className="text-sm text-theme-text">
        {verb} <code className="text-xs text-theme-text-dim">{event.ref}</code> — {event.reason}
        <span className="text-theme-text-dim">{status}</span>
      </p>
    );
  }
  if (event.type === "click_at" || event.type === "fill_at") {
    const verb = event.type === "click_at" ? "Clicked" : `Filled "${event.value}" at`;
    const status =
      item.resolvedApproval === "rejected"
        ? " (rejected by you)"
        : event.pending
          ? " (awaiting your approval)"
          : "";
    return (
      <p className="text-sm text-theme-text">
        {verb}{" "}
        <code className="text-xs text-theme-text-dim">
          ({Math.round(event.x)}, {Math.round(event.y)})
        </code>{" "}
        — {event.reason}
        <span className="text-theme-text-dim">{status}</span>
      </p>
    );
  }
  if (event.type === "invalid_ref") {
    return (
      <p className="text-xs text-theme-warn-fg">
        Tried to {event.tool} a stale reference — asked it to look again.
      </p>
    );
  }
  if (event.type === "ask_human") {
    return (
      <p className="text-sm text-theme-text">
        <strong>Question:</strong> {event.question}
        {item.humanAnswer && (
          <>
            <br />
            <span className="text-theme-text-dim">You answered: {item.humanAnswer}</span>
          </>
        )}
      </p>
    );
  }
  if (event.type === "done") {
    return <p className="text-sm font-medium text-theme-ok-fg">Done — {event.summary}</p>;
  }
  return <p className="text-sm font-medium text-theme-warn-fg">Reached the turn limit for this session.</p>;
}

/**
 * true-embedded-browser epic, embedded-guided-apply-assist story. The
 * packaged-Tauri-app equivalent of manual mode's "a real browser window
 * is open on your desktop" flow -- shows the already-authenticated
 * profile page INSIDE the embedded pane instead of spawning a
 * positioned OS-level Chrome window. A self-contained sibling to
 * `ProfileAssistClient`'s existing manual-mode UI (not a modification of
 * it) -- electron/browser mode keeps that flow entirely unchanged, per
 * this story's own design decision.
 *
 * "Refresh suggestions" reuses `suggestProfileFields()` unmodified
 * (see that function's own doc comment) -- the client takes the
 * snapshot itself via `snapshotEmbeddedWebview()` (a client-side
 * `embedded_webview_eval()` call, since there's no server-held
 * Playwright `Page` for this path) and hands it to
 * `suggestEmbeddedProfileFieldsAction()`, a thin server-side wrapper.
 */
type EmbeddedManualState =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "active" }
  | { status: "ending" }
  | { status: "error"; message: string };

function EmbeddedManualAssist({ sourceId, sources, onSourceIdChange, gigKey }: { gigKey?: string; sourceId: string; sources: { id: string; label: string }[]; onSourceIdChange: (id: string) => void }) {
  const [state, setState] = useState<EmbeddedManualState>({ status: "idle" });
  const [suggest, setSuggest] = useState<SuggestState>({ status: "idle" });
  const paneRef = useRef<HTMLDivElement>(null);

  async function handleRefreshSuggestions() {
    setSuggest({ status: "loading" });
    try {
      const snapshot = await snapshotEmbeddedWebview();
      const result = await suggestEmbeddedProfileFieldsAction(snapshot);
      if (!result.ok) {
        setSuggest({ status: "error", message: result.error });
        return;
      }
      setSuggest({ status: "success", suggestions: result.data });
    } catch (e) {
      setSuggest({ status: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }

  async function handleStart() {
    setState({ status: "starting" });
    setSuggest({ status: "idle" });
    const result = await resolveEmbeddedAssistSessionAction(sourceId, gigKey);
    if (!result.ok) {
      setState({ status: "error", message: result.error });
      return;
    }
    if (!paneRef.current) {
      setState({ status: "error", message: "gigradar profile-assist: embedded pane not mounted." });
      return;
    }
    try {
      const rect = paneRef.current.getBoundingClientRect();
      await showEmbeddedWebview(result.data.profileUrl, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      if (result.data.storageState.cookies.length > 0) {
        await setEmbeddedWebviewCookies(result.data.storageState.cookies);
        // Cookies are set against the webview's cookie store by domain,
        // not the currently-loaded page -- re-navigate so the profile
        // page's own first real request actually carries them (matches
        // the same "seed before the real request" ordering
        // session-capture.ts's own Google-SSO seeding already relies on).
        await showEmbeddedWebview(result.data.profileUrl, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      }
      setState({ status: "active" });
    } catch (e) {
      setState({ status: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }

  async function handleDone() {
    setState({ status: "ending" });
    setSuggest({ status: "idle" });
    await closeEmbeddedWebview().catch(() => {});
    setState({ status: "idle" });
  }

  if (state.status === "idle" || state.status === "starting" || state.status === "error") {
    return (
      <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-sm text-theme-text">
            Source
            <select
              value={sourceId}
              onChange={(e) => onSourceIdChange(e.target.value)}
              disabled={state.status === "starting"}
              className="rounded-md border border-theme-surface-border-strong px-2 py-1.5 text-sm text-theme-text"
            >
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => void handleStart()}
            disabled={state.status === "starting" || !sourceId}
            className="rounded-md border border-brand-accent bg-brand-accent px-4 py-1.5 text-sm font-medium text-theme-accent-ink transition-colors hover:bg-brand-accent/90 disabled:opacity-50"
          >
            {state.status === "starting" ? "Opening…" : "Start"}
          </button>
          {state.status === "error" && (
            <p role="alert" className="w-full text-xs text-theme-tier-red">
              {state.message}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-theme-text-dim">Sign in / navigate below if needed, then use the suggestions below or refresh them any time.</p>
        <button
          type="button"
          onClick={() => void handleDone()}
          disabled={state.status === "ending"}
          className="whitespace-nowrap rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1.5 text-sm font-medium text-theme-text hover:bg-theme-surface-raised disabled:opacity-50"
        >
          {state.status === "ending" ? "Closing…" : "Done"}
        </button>
      </div>
      <div ref={paneRef} className="mt-3 h-[600px] w-full rounded-md border border-dashed border-theme-surface-border-strong bg-theme-surface-raised" />

      <div className="mt-3">
        <button
          type="button"
          onClick={() => void handleRefreshSuggestions()}
          disabled={suggest.status === "loading"}
          className="rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1.5 text-sm font-medium text-theme-text hover:bg-theme-surface-raised disabled:opacity-50"
        >
          {suggest.status === "loading" ? "Thinking…" : "Refresh suggestions"}
        </button>

        {suggest.status === "error" && (
          <p role="alert" className="mt-2 text-xs text-theme-tier-red">
            {suggest.message}
          </p>
        )}

        {suggest.status === "success" && (
          <div className="mt-3 flex flex-col gap-2">
            {suggest.suggestions.length === 0 ? (
              <p className="text-sm text-theme-text-dim">No fields detected to suggest copy for.</p>
            ) : (
              suggest.suggestions.map((s, i) => (
                <div key={i} className="rounded-md border border-theme-surface-border bg-theme-surface-raised p-3">
                  <p className="text-xs font-semibold text-theme-text-dim">{s.fieldLabel}</p>
                  <p className="mt-1 text-sm text-theme-text">{s.suggestedValue}</p>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function ProfileAssistClient({
  sources,
  initialSourceId,
  gigContext,
}: {
  sources: { id: string; label: string }[];
  initialSourceId?: string;
  gigContext?: { url: string; title?: string; key?: string };
}) {
  const [tab, setTab] = useState<Tab>("manual");
  const [sourceId, setSourceId] = useState(
    initialSourceId && sources.some((s) => s.id === initialSourceId) ? initialSourceId : sources[0]?.id ?? "",
  );
  const [session, setSession] = useState<SessionState>({ status: "idle" });
  const [suggest, setSuggest] = useState<SuggestState>({ status: "idle" });
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [pendingEvent, setPendingEvent] = useState<Extract<LoopEvent, { type: "click" | "fill" | "click_at" | "fill_at" }> | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [humanAnswer, setHumanAnswer] = useState("");
  const runningRef = useRef(false);

  // embedded-profile-assist epic, embedded-view-readonly story. `viewMode`
  // is purely a display choice for Guided/Full-auto's session-active UI --
  // "native" (today's unchanged behavior: a separate real Chrome window,
  // this pane only shows the transcript) vs "embedded" (adds a live
  // screenshot pane alongside the SAME transcript, unmodified). Manual
  // mode never reads this -- the toggle only renders inside the
  // guided/full-auto branch below, matching design-discussion.md section
  // 4.2's "Manual mode the toggle is inert" call.
  const [viewMode, setViewMode] = useState<"native" | "embedded">("native");
  const [screenshot, setScreenshot] = useState<{ status: "idle" | "loading" | "loaded" | "error"; dataUrl?: string; message?: string }>({
    status: "idle",
  });
  // Read inside async loops (runUntilBlocked's while(true) spans many
  // state updates over real time) so a mid-loop viewMode toggle is seen
  // immediately rather than only on the next handler invocation.
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;

  // embedded-browser-and-guided-session epic, embedded-view-interactive
  // story. OFF by default whenever Embedded view is entered ("add as an
  // option, native flow is the safe default" -- design-discussion.md):
  // native mode's existing auto-start behavior is untouched below; Embedded
  // starts purely human-driven (click/type via clickSessionAtAction/
  // typeIntoSessionAction) until the human explicitly opts the agent back
  // in. Read inside runUntilBlocked's loop via a ref, same reasoning as
  // viewModeRef above -- a mid-loop toggle-off must stop the NEXT turn from
  // firing, not just be seen on a future handler call.
  const [agentEngaged, setAgentEngaged] = useState(false);
  const agentEngagedRef = useRef(agentEngaged);
  agentEngagedRef.current = agentEngaged;
  const [humanTypeText, setHumanTypeText] = useState("");

  // true-embedded-browser epic, embedded-automation-bridge wiring. Guided/
  // full-auto's OWN embedded pane in the packaged Tauri app -- distinct
  // from the "embedded view" screenshot-relay pane above (which shows a
  // real-chrome window's screenshot; this ref backs a REAL embedded
  // webview, no separate OS window at all). Only ever mounted when
  // isTauri() && tab !== "manual" -- see the render branch below.
  const guidedPaneRef = useRef<HTMLDivElement>(null);

  // embedded-vision-automation-mode story. The settings toggle
  // embedded-guided-apply-assist's own progress_note deferred until a
  // second real backend existed -- it now does. Only meaningful for
  // guided/full-auto in the packaged Tauri app (isTauri() && tab !==
  // "manual"); chosen once, before Start, and carried on `session` for
  // the rest of that session's life (see SessionState's own comment).
  const [automationBackend, setAutomationBackend] = useState<"dom" | "vision">("dom");

  async function refreshScreenshot(sessionId: string) {
    if (viewModeRef.current !== "embedded") return;
    setScreenshot((prev) => ({ ...prev, status: "loading" }));
    const result = await getSessionScreenshotAction(sessionId);
    if (!result.ok) {
      setScreenshot({ status: "error", message: result.error });
      return;
    }
    setScreenshot({ status: "loaded", dataUrl: result.data.dataUrl });
  }

  async function handleStart() {
    setSession({ status: "starting" });
    setTranscript([]);
    setPendingEvent(null);
    setPendingQuestion(null);
    setScreenshot({ status: "idle" });
    // Tab and AssistMode are the same union ("manual" | "guided" |
    // "full-auto") by design — the tab IS the mode, no mapping needed.
    const mode = tab;

    // true-embedded-browser epic, embedded-automation-bridge wiring. The
    // packaged-Tauri-app path for guided/full-auto: no server-held
    // Playwright session at all (see decideEmbeddedLoopTurnAction()'s own
    // header comment) -- resolve the real profileUrl + storageState via
    // the SAME resolveEmbeddedAssistSessionAction() manual mode already
    // uses (it doesn't care which mode is asking), show the real embedded
    // pane, seed cookies, then drive the loop via runUntilBlockedEmbedded().
    if (isTauri() && mode !== "manual") {
      const sessionId = crypto.randomUUID();
      const backend = automationBackend;
      const result = await resolveEmbeddedAssistSessionAction(sourceId);
      if (!result.ok) {
        setSession({ status: "error", message: result.error });
        return;
      }
      if (!guidedPaneRef.current) {
        setSession({ status: "error", message: "gigradar profile-assist: embedded pane not mounted." });
        return;
      }
      try {
        const rect = guidedPaneRef.current.getBoundingClientRect();
        await showEmbeddedWebview(result.data.profileUrl, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });
        if (result.data.storageState.cookies.length > 0) {
          await setEmbeddedWebviewCookies(result.data.storageState.cookies);
          await showEmbeddedWebview(result.data.profileUrl, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });
        }
        // embedded-vision-automation-mode story. Opens the server-side
        // InteractiveSessionGate every vision command checks -- MUST
        // happen before the first decideEmbeddedLoopTurnAction() call,
        // and only for an explicit, human-started foreground session
        // (never speculatively) per that story's own hard constraint.
        if (backend === "vision") {
          await beginEmbeddedVisionSession();
        }
      } catch (e) {
        setSession({ status: "error", message: e instanceof Error ? e.message : String(e) });
        return;
      }
      setSession({ status: "active", sessionId, isEmbedded: true, backend });
      setSuggest({ status: "idle" });
      setAgentEngaged(true);
      void runUntilBlockedEmbedded(sessionId, mode, backend);
      return;
    }

    const result = await startAssistSessionAction(sourceId, mode, gigContext?.key);
    if (!result.ok) {
      setSession({ status: "error", message: result.error });
      return;
    }
    setSession({ status: "active", sessionId: result.data.sessionId, isEmbedded: false, backend: "dom" });
    setSuggest({ status: "idle" });
    void refreshScreenshot(result.data.sessionId);
    // embedded-view-interactive story: Embedded view starts purely
    // human-driven -- only Native's unchanged auto-start behavior fires
    // here. handleToggleAgentEngaged() (below) is what starts the loop
    // once the human toggles it on inside Embedded.
    const startEngaged = viewModeRef.current !== "embedded";
    setAgentEngaged(startEngaged);
    if ((mode === "guided" || mode === "full-auto") && startEngaged) {
      void runUntilBlocked(result.data.sessionId);
    }
  }

  async function handleDone() {
    if (session.status !== "active") return;
    const sessionId = session.sessionId;
    setSession({ status: "ending" });

    if (session.isEmbedded) {
      if (session.backend === "vision") {
        await endEmbeddedVisionSession().catch(() => {});
      }
      await closeEmbeddedWebview().catch(() => {});
      await endEmbeddedLoopSessionAction(sessionId);
      setSession({ status: "idle" });
      setSuggest({ status: "idle" });
      setTranscript([]);
      setPendingEvent(null);
      setPendingQuestion(null);
      setScreenshot({ status: "idle" });
      return;
    }

    const result = await endAssistSessionAction(sessionId);
    if (!result.ok) {
      setSession({ status: "error", message: result.error });
      return;
    }
    setSession({ status: "idle" });
    setSuggest({ status: "idle" });
    setTranscript([]);
    setPendingEvent(null);
    setPendingQuestion(null);
    setScreenshot({ status: "idle" });
  }

  async function handleRefreshSuggestions() {
    if (session.status !== "active") return;
    setSuggest({ status: "loading" });
    const result = await suggestProfileFieldsAction(session.sessionId);
    if (!result.ok) {
      setSuggest({ status: "error", message: result.error });
      return;
    }
    setSuggest({ status: "success", suggestions: result.data });
  }

  /** Keeps calling advanceLoopTurnAction() until an event needs a human (a pending approval or an unanswered question), agentEngaged is toggled off mid-loop (embedded-view-interactive story -- checked at the top of every iteration so a toggle-off stops the NEXT turn, not just future handler calls), or the loop is over (done/turn_limit_reached). Each intermediate event is appended to the transcript as it arrives. */
  async function runUntilBlocked(sessionId: string) {
    if (runningRef.current) return;
    runningRef.current = true;
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (!agentEngagedRef.current) return;
        setTranscript((prev) => [...prev, { kind: "advancing" }]);
        const result = await advanceLoopTurnAction(sessionId);
        setTranscript((prev) => prev.slice(0, -1)); // drop the "advancing" placeholder

        if (!result.ok) {
          setTranscript((prev) => [...prev, { kind: "error", message: result.error }]);
          return;
        }

        const event = result.data;
        setTranscript((prev) => [...prev, { kind: "event", event }]);
        void refreshScreenshot(sessionId);

        if (event.type === "click" || event.type === "fill") {
          if (event.pending) {
            setPendingEvent(event);
            setEditValue(event.value ?? "");
            return;
          }
          continue; // full-auto executed already — keep going (Guided reaches here only via read/invalid_ref)
        }
        if (event.type === "ask_human") {
          setPendingQuestion(event.question);
          return;
        }
        if (event.type === "done" || event.type === "turn_limit_reached") {
          return;
        }
        // "read" / "invalid_ref" — no human input needed, keep advancing.
      }
    } finally {
      runningRef.current = false;
    }
  }

  /**
   * true-embedded-browser epic, embedded-automation-bridge wiring. The
   * embedded-pane equivalent of runUntilBlocked() above -- drives
   * decideEmbeddedLoopTurnAction()'s own split protocol: `need_snapshot`
   * is fulfilled by calling snapshotEmbeddedWebview() (client-side
   * embedded_webview_eval()) then provideEmbeddedSnapshotAction();
   * `need_execution` (full-auto only) is fulfilled by
   * clickEmbeddedElementByRef()/fillEmbeddedElementByRef() then
   * provideEmbeddedActionOutcomeAction(). Every OTHER event
   * (read/click-pending/fill-pending/invalid_ref/ask_human/done/
   * turn_limit_reached) is handled identically to runUntilBlocked() --
   * same transcript/pendingEvent/pendingQuestion state, same control flow.
   */
  /**
   * embedded-vision-automation-mode story. Executes a `needsExecution`/
   * `need_execution`/`need_visual_execution` payload against whichever
   * backend produced it -- a ref means the DOM/eval-bridge backend
   * (clickEmbeddedElementByRef()/fillEmbeddedElementByRef()); x/y means
   * vision (clickEmbeddedVisionPoint(), which moves the REAL OS cursor,
   * then typeEmbeddedVisionText() for a fill). Shared by
   * runUntilBlockedEmbedded()'s full-auto path and handleApproval()'s
   * guided-approval path so the two never drift out of sync.
   */
  async function executeEmbeddedAction(
    needsExecution:
      | { tool: "click" | "fill"; ref: string; value?: string }
      | { tool: "click_at" | "fill_at"; x: number; y: number; value?: string },
  ): Promise<string> {
    if ("ref" in needsExecution) {
      return needsExecution.tool === "click" ? clickEmbeddedElementByRef(needsExecution.ref) : fillEmbeddedElementByRef(needsExecution.ref, needsExecution.value ?? "");
    }
    await clickEmbeddedVisionPoint(needsExecution.x, needsExecution.y);
    if (needsExecution.tool === "fill_at") {
      await typeEmbeddedVisionText(needsExecution.value ?? "");
      return `Filled at (${needsExecution.x}, ${needsExecution.y}) with the provided value.`;
    }
    return `Clicked at (${needsExecution.x}, ${needsExecution.y}).`;
  }

  /**
   * true-embedded-browser epic, embedded-automation-bridge wiring. The
   * embedded-pane equivalent of runUntilBlocked() above -- drives
   * decideEmbeddedLoopTurnAction()'s own split protocol: `need_snapshot`/
   * `need_visual_snapshot` is fulfilled by calling
   * snapshotEmbeddedWebview()/captureEmbeddedVisionScreenshot() then
   * provideEmbeddedSnapshotAction()/provideEmbeddedVisualSnapshotAction();
   * `need_execution`/`need_visual_execution` (full-auto only) is
   * fulfilled via executeEmbeddedAction() then
   * provideEmbeddedActionOutcomeAction(). Every OTHER event
   * (read/read_visual/click(_at)-pending/fill(_at)-pending/invalid_ref/
   * ask_human/done/turn_limit_reached) is handled identically to
   * runUntilBlocked() -- same transcript/pendingEvent/pendingQuestion
   * state, same control flow, regardless of backend.
   */
  async function runUntilBlockedEmbedded(sessionId: string, mode: "guided" | "full-auto", backend: "dom" | "vision") {
    if (runningRef.current) return;
    runningRef.current = true;
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        if (!agentEngagedRef.current) return;
        setTranscript((prev) => [...prev, { kind: "advancing" }]);
        let result = await decideEmbeddedLoopTurnAction(sessionId, mode, backend);

        if (result.ok && result.data.type === "need_snapshot") {
          try {
            const snapshot = await snapshotEmbeddedWebview();
            result = await provideEmbeddedSnapshotAction(sessionId, snapshot);
          } catch (e) {
            result = { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        } else if (result.ok && result.data.type === "need_visual_snapshot") {
          try {
            const imageDataUrl = await captureEmbeddedVisionScreenshot();
            result = await provideEmbeddedVisualSnapshotAction(sessionId, imageDataUrl);
          } catch (e) {
            result = { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        } else if (result.ok && result.data.type === "need_execution") {
          try {
            const outcome = await executeEmbeddedAction(result.data);
            result = await provideEmbeddedActionOutcomeAction(sessionId, outcome);
          } catch (e) {
            result = { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        } else if (result.ok && result.data.type === "need_visual_execution") {
          try {
            const outcome = await executeEmbeddedAction(result.data);
            result = await provideEmbeddedActionOutcomeAction(sessionId, outcome);
          } catch (e) {
            result = { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        }

        setTranscript((prev) => prev.slice(0, -1)); // drop the "advancing" placeholder

        if (!result.ok) {
          setTranscript((prev) => [...prev, { kind: "error", message: result.error }]);
          return;
        }

        const event = result.data;
        setTranscript((prev) => [...prev, { kind: "event", event }]);

        if (event.type === "click" || event.type === "fill" || event.type === "click_at" || event.type === "fill_at") {
          if (event.pending) {
            setPendingEvent(event);
            setEditValue(event.value ?? "");
            return;
          }
          continue; // full-auto executed already — keep going (Guided reaches here only via read/invalid_ref)
        }
        if (event.type === "ask_human") {
          setPendingQuestion(event.question);
          return;
        }
        if (event.type === "done" || event.type === "turn_limit_reached") {
          return;
        }
        // "read" / "read_visual" / "invalid_ref" — no human input needed, keep advancing.
      }
    } finally {
      runningRef.current = false;
    }
  }

  async function handleApproval(approve: boolean, useEditedValue: boolean) {
    if (session.status !== "active" || !pendingEvent) return;
    const sessionId = session.sessionId;
    const finalValue = useEditedValue ? editValue : undefined;

    if (session.isEmbedded) {
      const backend = session.backend;
      const result = await resolveEmbeddedApprovalAction(sessionId, approve, finalValue);
      setTranscript((prev) =>
        prev.map((item, i) =>
          i === prev.length - 1 && item.kind === "event"
            ? { ...item, resolvedApproval: approve ? "approved" : "rejected" }
            : item,
        ),
      );
      setPendingEvent(null);
      if (!result.ok) {
        setTranscript((prev) => [...prev, { kind: "error", message: result.error }]);
        return;
      }
      const needsExecution = result.data.needsExecution;
      if (needsExecution) {
        try {
          const outcome = await executeEmbeddedAction(needsExecution);
          const outcomeResult = await provideEmbeddedActionOutcomeAction(sessionId, outcome);
          if (!outcomeResult.ok) {
            setTranscript((prev) => [...prev, { kind: "error", message: outcomeResult.error }]);
            return;
          }
        } catch (e) {
          setTranscript((prev) => [...prev, { kind: "error", message: e instanceof Error ? e.message : String(e) }]);
          return;
        }
      }
      void runUntilBlockedEmbedded(sessionId, tab as "guided" | "full-auto", backend);
      return;
    }

    const result = await resolveApprovalAction(sessionId, approve, finalValue);
    setTranscript((prev) =>
      prev.map((item, i) =>
        i === prev.length - 1 && item.kind === "event"
          ? { ...item, resolvedApproval: approve ? "approved" : "rejected" }
          : item,
      ),
    );
    setPendingEvent(null);
    if (!result.ok) {
      setTranscript((prev) => [...prev, { kind: "error", message: result.error }]);
      return;
    }
    void runUntilBlocked(sessionId);
  }

  async function handleAnswerHuman() {
    if (session.status !== "active" || !pendingQuestion) return;
    const sessionId = session.sessionId;
    const answer = humanAnswer;
    const result = await answerHumanAction(sessionId, answer);
    setTranscript((prev) =>
      prev.map((item, i) => (i === prev.length - 1 && item.kind === "event" ? { ...item, humanAnswer: answer } : item)),
    );
    setPendingQuestion(null);
    setHumanAnswer("");
    if (!result.ok) {
      setTranscript((prev) => [...prev, { kind: "error", message: result.error }]);
      return;
    }
    void runUntilBlocked(sessionId);
  }

  /** Flips agentEngaged; turning it ON resumes the existing propose/approve loop without ending/restarting the assist session (embedded-view-interactive story). */
  function handleToggleAgentEngaged() {
    if (session.status !== "active") return;
    const next = !agentEngaged;
    setAgentEngaged(next);
    if (next) void runUntilBlocked(session.sessionId);
  }

  /** Ratio-scales the click against the rendered <img>'s own dimensions -- independent of actual display size -- before sending it to clickSessionAtAction. Disabled while a turn is in flight (runningRef) so a human click can't interleave with an in-flight agent turn. */
  async function handleEmbeddedClick(e: MouseEvent<HTMLImageElement>) {
    if (session.status !== "active" || runningRef.current) return;
    const sessionId = session.sessionId;
    const img = e.currentTarget;
    const xRatio = e.nativeEvent.offsetX / img.clientWidth;
    const yRatio = e.nativeEvent.offsetY / img.clientHeight;
    setScreenshot((prev) => ({ ...prev, status: "loading" }));
    const result = await clickSessionAtAction(sessionId, xRatio, yRatio);
    if (!result.ok) {
      setScreenshot({ status: "error", message: result.error });
      return;
    }
    setScreenshot({ status: "loaded", dataUrl: result.data.dataUrl });
  }

  /** Types humanTypeText into whatever element currently has focus on the real page, then clears the input -- matches normal keyboard-typing semantics (the human clicks a field first, same as a real browser). */
  async function handleEmbeddedType() {
    if (session.status !== "active" || runningRef.current || !humanTypeText) return;
    const sessionId = session.sessionId;
    const text = humanTypeText;
    setHumanTypeText("");
    setScreenshot((prev) => ({ ...prev, status: "loading" }));
    const result = await typeIntoSessionAction(sessionId, text);
    if (!result.ok) {
      setScreenshot({ status: "error", message: result.error });
      return;
    }
    setScreenshot({ status: "loaded", dataUrl: result.data.dataUrl });
  }

  const startForm = (
    <div className="flex flex-wrap items-end gap-3">
      <label className="flex flex-col gap-1 text-sm text-theme-text">
        Source
        <select
          value={sourceId}
          onChange={(e) => setSourceId(e.target.value)}
          disabled={session.status === "starting"}
          className="rounded-md border border-theme-surface-border-strong px-2 py-1.5 text-sm text-theme-text"
        >
          {sources.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      {isTauri() && tab !== "manual" && (
        <label className="flex flex-col gap-1 text-sm text-theme-text">
          Automation backend
          <select
            value={automationBackend}
            onChange={(e) => setAutomationBackend(e.target.value as "dom" | "vision")}
            disabled={session.status === "starting"}
            className="rounded-md border border-theme-surface-border-strong px-2 py-1.5 text-sm text-theme-text"
          >
            <option value="dom">DOM (default, fast, never moves your cursor)</option>
            <option value="vision">Vision (fallback -- moves your real cursor while it works)</option>
          </select>
          {automationBackend === "vision" && (
            <span className="text-xs text-theme-warn-fg">
              Vision mode will move your mouse cursor while it&apos;s running. Stay at your screen while it works.
            </span>
          )}
        </label>
      )}
      <button
        type="button"
        onClick={handleStart}
        disabled={session.status === "starting" || !sourceId}
        className="rounded-md border border-brand-accent bg-brand-accent px-4 py-1.5 text-sm font-medium text-theme-accent-ink transition-colors hover:bg-brand-accent/90 disabled:opacity-50"
      >
        {session.status === "starting" ? "Opening browser…" : "Start"}
      </button>
      {session.status === "error" && (
        <p role="alert" className="w-full text-xs text-theme-tier-red">
          {session.message}
        </p>
      )}
    </div>
  );

  const doneButton = (
    <button
      type="button"
      onClick={handleDone}
      disabled={session.status === "ending"}
      className="whitespace-nowrap rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1.5 text-sm font-medium text-theme-text hover:bg-theme-surface-raised disabled:opacity-50"
    >
      {session.status === "ending" ? "Closing…" : "Done"}
    </button>
  );

  return (
    <div className="mt-6 flex flex-col gap-4">
      {gigContext && (
        <div className="rounded-lg border border-brand-accent/40 bg-brand-accent/5 p-3 text-sm text-theme-text">
          <p>
            Starting profile assist for <strong>{gigContext.title ?? "this gig"}</strong>.{" "}
            <a href={gigContext.url} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2">
              Open the original listing ↗
            </a>
          </p>
          <p className="mt-1 text-xs text-theme-text-dim">
            {gigContext.key
              ? "Start opens the tracked listing. Follow its application link and review the form before submitting."
              : "Start opens the source’s profile page. Keep the listing open in another tab for reference."}
          </p>
        </div>
      )}

      <div className="flex gap-2" role="tablist" aria-label="Autonomy mode">
        {TABS.filter((t) => !gigContext?.key || t.id === "manual").map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            disabled={!t.enabled}
            onClick={() => t.enabled && session.status === "idle" && setTab(t.id)}
            className={tabButtonClass(tab === t.id, t.enabled)}
            title={t.enabled ? undefined : "Coming soon"}
          >
            {t.label}
            {!t.enabled && <span className="ml-1 text-xs">(soon)</span>}
          </button>
        ))}
      </div>

      {tab === "manual" &&
        (isTauri() ? (
          <EmbeddedManualAssist sourceId={sourceId} sources={sources} onSourceIdChange={setSourceId} gigKey={gigContext?.key} />
        ) : (
          <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
            {session.status === "idle" || session.status === "starting" || session.status === "error" ? (
              startForm
            ) : (
              <div className="flex flex-col gap-4">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm text-theme-text-dim">
                    A real browser window is open on your desktop — sign in / navigate if needed, then use the
                    suggestions below or refresh them any time.
                  </p>
                  {doneButton}
                </div>

                <div>
                  <button
                    type="button"
                    onClick={handleRefreshSuggestions}
                    disabled={suggest.status === "loading" || session.status !== "active"}
                    className="rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1.5 text-sm font-medium text-theme-text hover:bg-theme-surface-raised disabled:opacity-50"
                  >
                    {suggest.status === "loading" ? "Thinking…" : "Refresh suggestions"}
                  </button>

                  {suggest.status === "error" && (
                    <p role="alert" className="mt-2 text-xs text-theme-tier-red">
                      {suggest.message}
                    </p>
                  )}

                  {suggest.status === "success" && (
                    <div className="mt-3 flex flex-col gap-2">
                      {suggest.suggestions.length === 0 ? (
                        <p className="text-sm text-theme-text-dim">No fields detected to suggest copy for.</p>
                      ) : (
                        suggest.suggestions.map((s, i) => (
                          <div key={i} className="rounded-md border border-theme-surface-border bg-theme-surface-raised p-3">
                            <p className="text-xs font-semibold text-theme-text-dim">{s.fieldLabel}</p>
                            <p className="mt-1 text-sm text-theme-text">{s.suggestedValue}</p>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ))}

      {(tab === "guided" || tab === "full-auto") && (
        <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
          {session.status === "idle" || session.status === "starting" || session.status === "error" ? (
            startForm
          ) : session.status === "active" && session.isEmbedded ? (
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-theme-text-dim">
                  {tab === "guided"
                    ? "The session is embedded below — every proposed action needs your approval below before it happens."
                    : "The session is embedded below — the LLM acts on it directly. It'll pause and ask if it's unsure."}
                </p>
                {doneButton}
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div ref={guidedPaneRef} className="h-[600px] w-full rounded-md border border-dashed border-theme-surface-border-strong bg-theme-surface-raised" />
                <div className="flex flex-col gap-2 rounded-md border border-theme-surface-border bg-theme-surface-raised p-3">
                  {transcript.length === 0 ? (
                    <p className="text-xs text-theme-text-dim">Starting…</p>
                  ) : (
                    transcript.map((item, i) => <TranscriptLine key={i} item={item} />)
                  )}
                </div>
              </div>

              {pendingEvent && (
                <div className="rounded-md border border-theme-warn-border bg-theme-warn-bg p-3">
                  <p className="text-sm text-theme-warn-fg">
                    Proposed: {pendingEvent.type === "click" || pendingEvent.type === "click_at" ? "click" : "fill"}{" "}
                    <code className="text-xs">{"x" in pendingEvent ? `(${Math.round(pendingEvent.x)}, ${Math.round(pendingEvent.y)})` : pendingEvent.ref}</code>
                    {(pendingEvent.type === "fill" || pendingEvent.type === "fill_at") && (
                      <>
                        {" "}
                        with{" "}
                        <input
                          type="text"
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                          className="rounded border border-theme-surface-border-strong px-1.5 py-0.5 text-sm"
                        />
                      </>
                    )}
                    {" — "}
                    {pendingEvent.reason}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      onClick={() => handleApproval(true, pendingEvent.type === "fill" || pendingEvent.type === "fill_at")}
                      className="rounded-md border border-theme-ok-border bg-green-600 px-3 py-1 text-sm font-medium text-white hover:bg-green-700"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => handleApproval(false, false)}
                      className="rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1 text-sm font-medium text-theme-text hover:bg-theme-surface-raised"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              )}

              {pendingQuestion && (
                <div className="rounded-md border border-theme-info-border bg-theme-info-bg p-3">
                  <p className="text-sm text-theme-info-fg">{pendingQuestion}</p>
                  <div className="mt-2 flex gap-2">
                    <input
                      type="text"
                      value={humanAnswer}
                      onChange={(e) => setHumanAnswer(e.target.value)}
                      placeholder="Your answer…"
                      className="flex-1 rounded-md border border-theme-surface-border-strong px-2 py-1 text-sm"
                    />
                    <button
                      type="button"
                      onClick={handleAnswerHuman}
                      disabled={!humanAnswer.trim()}
                      className="whitespace-nowrap rounded-md border border-brand-accent bg-brand-accent px-3 py-1 text-sm font-medium text-theme-accent-ink disabled:opacity-50"
                    >
                      Answer
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-theme-text-dim">
                  {viewMode === "embedded"
                    ? agentEngaged
                      ? "A live view of the session below (auto-refreshes as the agent acts) — click \"Pause agent\" any time to drive it yourself instead."
                      : "A live view of the session below — click or type directly into it, or click \"Let agent drive\" to hand it back to the AI."
                    : tab === "guided"
                      ? "A real browser window is open on your desktop, positioned to the side — every proposed action needs your approval below before it happens."
                      : "A real browser window is open on your desktop, positioned to the side — the LLM acts on it directly. It'll pause and ask if it's unsure."}
                </p>
                <div className="flex items-center gap-2">
                  {viewMode === "embedded" && (
                    <button
                      type="button"
                      onClick={handleToggleAgentEngaged}
                      className="whitespace-nowrap rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1.5 text-sm font-medium text-theme-text hover:bg-theme-surface-raised"
                    >
                      {agentEngaged ? "Pause agent" : "Let agent drive"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const next = viewMode === "native" ? "embedded" : "native";
                      setViewMode(next);
                      setAgentEngaged(next !== "embedded");
                      if (next === "embedded" && session.status === "active") void refreshScreenshot(session.sessionId);
                    }}
                    className="whitespace-nowrap rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1.5 text-sm font-medium text-theme-text hover:bg-theme-surface-raised"
                  >
                    {viewMode === "embedded" ? "Switch to native window" : "Switch to embedded view"}
                  </button>
                  {doneButton}
                </div>
              </div>

              <div className={viewMode === "embedded" ? "grid grid-cols-2 gap-4" : undefined}>
                {viewMode === "embedded" && (
                  <div className="flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={() => session.status === "active" && void refreshScreenshot(session.sessionId)}
                      disabled={screenshot.status === "loading" || session.status !== "active"}
                      className="self-start rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1.5 text-sm font-medium text-theme-text hover:bg-theme-surface-raised disabled:opacity-50"
                    >
                      {screenshot.status === "loading" ? "Refreshing…" : "Refresh"}
                    </button>
                    <div className="flex min-h-[300px] items-center justify-center rounded-md border border-theme-surface-border bg-theme-surface-raised p-2">
                      {screenshot.status === "error" ? (
                        <p role="alert" className="p-3 text-xs text-theme-tier-red">
                          {screenshot.message}
                        </p>
                      ) : screenshot.dataUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element -- a Playwright-screenshot data URL, not a static asset next/image can optimize.
                        <img
                          src={screenshot.dataUrl}
                          alt="Live view of the session's current page — click to interact"
                          onClick={(e) => void handleEmbeddedClick(e)}
                          className={`w-full rounded ${runningRef.current ? "cursor-wait" : "cursor-pointer"}`}
                        />
                      ) : (
                        <p className="text-xs text-theme-text-dim">Loading…</p>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={humanTypeText}
                        onChange={(e) => setHumanTypeText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void handleEmbeddedType();
                        }}
                        placeholder="Click a field above, then type here…"
                        aria-label="Text to type into the embedded session"
                        className="flex-1 rounded-md border border-theme-surface-border-strong px-2 py-1 text-sm"
                      />
                      <button
                        type="button"
                        onClick={() => void handleEmbeddedType()}
                        disabled={!humanTypeText || session.status !== "active"}
                        className="whitespace-nowrap rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1 text-sm font-medium text-theme-text hover:bg-theme-surface-raised disabled:opacity-50"
                      >
                        Type
                      </button>
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-2 rounded-md border border-theme-surface-border bg-theme-surface-raised p-3">
                  {transcript.length === 0 ? (
                    <p className="text-xs text-theme-text-dim">Starting…</p>
                  ) : (
                    transcript.map((item, i) => <TranscriptLine key={i} item={item} />)
                  )}
                </div>
              </div>

              {pendingEvent && (
                <div className="rounded-md border border-theme-warn-border bg-theme-warn-bg p-3">
                  <p className="text-sm text-theme-warn-fg">
                    Proposed: {pendingEvent.type === "click" || pendingEvent.type === "click_at" ? "click" : "fill"}{" "}
                    <code className="text-xs">{"x" in pendingEvent ? `(${Math.round(pendingEvent.x)}, ${Math.round(pendingEvent.y)})` : pendingEvent.ref}</code>
                    {(pendingEvent.type === "fill" || pendingEvent.type === "fill_at") && (
                      <>
                        {" "}
                        with{" "}
                        <input
                          type="text"
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                          className="rounded border border-theme-surface-border-strong px-1.5 py-0.5 text-sm"
                        />
                      </>
                    )}
                    {" — "}
                    {pendingEvent.reason}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      onClick={() => handleApproval(true, pendingEvent.type === "fill" || pendingEvent.type === "fill_at")}
                      className="rounded-md border border-theme-ok-border bg-green-600 px-3 py-1 text-sm font-medium text-white hover:bg-green-700"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={() => handleApproval(false, false)}
                      className="rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 py-1 text-sm font-medium text-theme-text hover:bg-theme-surface-raised"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              )}

              {pendingQuestion && (
                <div className="rounded-md border border-theme-info-border bg-theme-info-bg p-3">
                  <p className="text-sm text-theme-info-fg">{pendingQuestion}</p>
                  <div className="mt-2 flex gap-2">
                    <input
                      type="text"
                      value={humanAnswer}
                      onChange={(e) => setHumanAnswer(e.target.value)}
                      placeholder="Your answer…"
                      className="flex-1 rounded-md border border-theme-surface-border-strong px-2 py-1 text-sm"
                    />
                    <button
                      type="button"
                      onClick={handleAnswerHuman}
                      disabled={!humanAnswer.trim()}
                      className="whitespace-nowrap rounded-md border border-brand-accent bg-brand-accent px-3 py-1 text-sm font-medium text-theme-accent-ink disabled:opacity-50"
                    >
                      Answer
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
