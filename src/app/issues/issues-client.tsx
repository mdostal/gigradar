"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import {
  cancelCaptureAction,
  checkCaptureReadinessAction,
  finishCaptureAction,
  startCaptureAction,
} from "@/app/config/actions";
import type { StoredIssue } from "@/lib/notify/issues";
import {
  checkCopilotReadinessAction,
  finishApplyCopilotAction,
  finishCopilotSessionAction,
  openApplyCopilotAction,
  openCopilotSessionAction,
  resolveIssueAction,
  retrySourceAction,
} from "./actions";
import { checkAgainAction } from "./outage-actions";
import type { OutageFix } from "./outage-fixes";
import { OpenInT3Link } from "../open-in-t3-link";

const SEVERITY_BADGE_CLASS: Record<StoredIssue["severity"], string> = {
  warning: "bg-theme-warn-bg text-theme-warn-fg ring-1 ring-inset ring-theme-warn-border",
  error: "bg-theme-err-bg text-theme-err-fg ring-1 ring-inset ring-theme-err-border",
};

const VERIFICATION_ISSUE_TITLE = "Needs human verification";
/** Same value as HUMAN_VERIFICATION_ISSUE_TITLE in lib/apply/apply-loop.ts (not imported: that module is server-only). */
const APPLY_VERIFICATION_ISSUE_TITLE = "Application needs human verification";

/** An application parked on a challenge: the co-pilot opens on it by issue id (the server reads the queue item from the issue). */
function isApplyVerification(issue: StoredIssue): boolean {
  return (
    issue.title === APPLY_VERIFICATION_ISSUE_TITLE &&
    typeof issue.context?.applyQueueId === "number"
  );
}

/** What an issue is about, for grouping and for unique button names: its source id when it has one, else the raising module. */
function issueSubject(issue: StoredIssue): string {
  const sourceId = issue.context?.sourceId;
  return typeof sourceId === "string" && sourceId.length > 0 ? sourceId : issue.source;
}

/** Issues sharing a title collapse into one group once there are this many (e.g. seven "Source fetch failed"). */
const GROUP_AT = 3;

function groupIssues(issues: StoredIssue[]): Array<StoredIssue | { title: string; items: StoredIssue[] }> {
  const byTitle = new Map<string, StoredIssue[]>();
  for (const issue of issues) byTitle.set(issue.title, [...(byTitle.get(issue.title) ?? []), issue]);
  const out: Array<StoredIssue | { title: string; items: StoredIssue[] }> = [];
  const placed = new Set<string>();
  for (const issue of issues) {
    const same = byTitle.get(issue.title)!;
    if (same.length < GROUP_AT) {
      out.push(issue);
    } else if (!placed.has(issue.title)) {
      placed.add(issue.title);
      out.push({ title: issue.title, items: same });
    }
  }
  return out;
}

function ResolveAllButton({ items }: { items: StoredIssue[] }) {
  const [armed, setArmed] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  function handleClick() {
    if (!armed) {
      setArmed(true);
      return;
    }
    setError(null);
    startTransition(async () => {
      for (const issue of items) {
        const result = await resolveIssueAction(issue.id);
        if (!result.ok) {
          setError(result.error);
          break;
        }
      }
      setArmed(false);
    });
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={handleClick}
        onBlur={() => !isPending && setArmed(false)}
        disabled={isPending}
        className={`${actionButtonClass} ${armed ? "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg" : ""}`}
      >
        {isPending ? "Resolving…" : armed ? `Confirm: resolve all ${items.length}` : `Resolve all ${items.length}`}
      </button>
      {error && <span role="alert" className="text-xs text-theme-err-fg">{error}</span>}
    </span>
  );
}

function IssueGroup({
  title,
  items,
  captureEligibleSourceIds,
  outageFixes,
}: {
  title: string;
  items: StoredIssue[];
  captureEligibleSourceIds: Set<string>;
  outageFixes: Record<string, OutageFix>;
}) {
  const subjects = [...new Set(items.map(issueSubject))];
  const severity = items.some((i) => i.severity === "error") ? "error" : "warning";
  return (
    <details className="group rounded-md border border-theme-surface-border">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 p-3 [&::-webkit-details-marker]:hidden">
        <span
          aria-hidden="true"
          className="inline-block text-theme-text-dim transition-transform duration-200 group-open:rotate-90 motion-reduce:transition-none"
        >
          ›
        </span>
        <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${SEVERITY_BADGE_CLASS[severity]}`}>
          {severity}
        </span>
        <span className="font-medium text-theme-text">
          {title} <span className="text-theme-text-dim">· {items.length}</span>
        </span>
        <span className="min-w-0 basis-full truncate pl-5 text-xs text-theme-text-dim sm:basis-auto sm:pl-0">
          {subjects.join(", ")}
        </span>
      </summary>
      <div className="flex flex-col gap-3 border-t border-theme-surface-border p-3">
        <div>
          <ResolveAllButton items={items} />
        </div>
        {items.map((issue) => (
          <IssueRow key={issue.id} issue={issue} resolvable captureEligibleSourceIds={captureEligibleSourceIds} outageFix={outageFixes[issue.id]} />
        ))}
      </div>
    </details>
  );
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/**
 * A derived stuck-application issue (lib/apply/stuck.ts) and its gig key.
 * These get the Open in T3 prompt link and never a host-browser action:
 * "Open browser to help clear it" opens a browser on the host (PANT-3098).
 */
function stuckGigKey(issue: StoredIssue): string | null {
  if (issue.context?.kind !== "stuck-application") return null;
  const gigKey = issue.context.gigKey;
  return typeof gigKey === "string" && gigKey.length > 0 ? gigKey : null;
}

/** `issue.context` is `Record<string, unknown> | null` — narrow the two fields raiseIssue() sets for this issue title (scheduler/index.ts) before trusting them as strings. */
function verificationContext(
  issue: StoredIssue,
): { sourceId: string; blockedUrl: string } | null {
  if (issue.title !== VERIFICATION_ISSUE_TITLE) return null;
  const sourceId = issue.context?.sourceId;
  const blockedUrl = issue.context?.blockedUrl;
  if (typeof sourceId !== "string" || typeof blockedUrl !== "string")
    return null;
  return { sourceId, blockedUrl };
}

/** Titles scheduler/index.ts's runCycle() ever raises for a source erroring outright (as opposed to e.g. "Auto-fire submit failed", which also carries a context.sourceId but names a DRAFT problem, not a SOURCE problem — retrying the source wouldn't act on that). */
const SOURCE_DOWN_ISSUE_TITLES = new Set([
  VERIFICATION_ISSUE_TITLE,
  "Needs sign-in",
  "Source fetch failed",
]);

/**
 * source-status-features epic, inline-issue-actions story: for the
 * "this source is down" issue titles, every scheduler-raised instance
 * carries `context.sourceId` (see scheduler/index.ts's `raiseIssue()` call
 * sites) — the same structured, non-fragile signal `resolveIssuesForSource()`
 * cross-references server-side, reused here client-side to decide whether
 * "Retry now" / "Capture login" can target a real source. Deliberately not a
 * keyword match on `issue.message`.
 */
function issueSourceId(issue: StoredIssue): string | null {
  if (!SOURCE_DOWN_ISSUE_TITLES.has(issue.title)) return null;
  const sourceId = issue.context?.sourceId;
  return typeof sourceId === "string" ? sourceId : null;
}

const actionButtonClass =
  "rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-raised disabled:opacity-50";

/**
 * "Retry now" — re-runs just this one source's fetch immediately instead of
 * waiting for the next scheduled cycle, and reports the real outcome. A
 * success also resolves this source's open issues server-side
 * (retrySourceAction calls resolveIssuesForSource()), so the row disappears
 * from the open list via the same revalidatePath()-driven refresh
 * `resolveIssueAction` already relies on — no local "hide" bookkeeping here.
 */
function RetryNowButton({ sourceId }: { sourceId: string }) {
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<
    { ok: true; foundCount: number } | { ok: false; error: string } | null
  >(null);

  function handleRetry() {
    setResult(null);
    startTransition(async () => {
      const outcome = await retrySourceAction(sourceId);
      setResult(
        outcome.ok
          ? { ok: true, foundCount: outcome.data.foundCount }
          : { ok: false, error: outcome.error },
      );
    });
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={handleRetry}
        disabled={isPending}
        aria-label={isPending ? `Retrying ${sourceId}` : `Retry ${sourceId} now`}
        className={actionButtonClass}
      >
        {isPending ? "Retrying…" : "Retry now"}
      </button>
      {result?.ok === true && (
        <p role="status" className="text-xs text-theme-ok-fg">
          ✓ Succeeded — found {result.foundCount} gig
          {result.foundCount === 1 ? "" : "s"}. Issue resolved.
        </p>
      )}
      {result?.ok === false && (
        <p role="alert" className="text-xs text-theme-err-fg">
          Still failing: {result.error}
        </p>
      )}
    </div>
  );
}

/**
 * Lean, self-contained "Capture login" flow for an issue on a source whose
 * `SourceConfig.settings.customAuth`/registry entry needs a browser-session
 * login (see page.tsx's `captureEligibleSourceIds()`) — mirrors
 * config-client.tsx's own `CaptureLoginControl`, but intentionally NOT
 * shared with it: that component is wired to a draft-array row index and a
 * bank of `useState<Record<number, ...>>` maps this page has no equivalent
 * of. Reuses the exact same Server Actions (`startCaptureAction` etc.), same
 * "spawn a real headed browser, wait for the user, then finish/cancel"
 * mechanism, same as every other Capture Login entry point in this app.
 */
export function CaptureLoginAction({
  sourceId,
  label = "Capture login",
  name = sourceId,
  onCaptured,
}: {
  sourceId: string;
  label?: string;
  /** What the person calls this source. */
  name?: string;
  onCaptured?: () => void;
}) {
  const [isPending, startTransition] = useTransition();
  const [state, setState] = useState<
    | { status: "idle" }
    | { status: "waiting"; captureId: string }
    | { status: "success"; path: string }
    | { status: "success-portunus" }
    | { status: "error"; message: string }
  >({ status: "idle" });
  const [readinessNote, setReadinessNote] = useState<string | null>(null);

  function handleStart() {
    startTransition(async () => {
      const result = await startCaptureAction(sourceId);
      setState(
        result.ok
          ? { status: "waiting", captureId: result.data.captureId }
          : { status: "error", message: result.error },
      );
    });
  }

  function handleFinish() {
    if (state.status !== "waiting") return;
    const { captureId } = state;
    startTransition(async () => {
      const result = await finishCaptureAction(captureId, sourceId);
      if (!result.ok) {
        setState({ status: "error", message: result.error });
        return;
      }
      setState(
        result.data.backend === "local"
          ? { status: "success", path: result.data.path }
          : { status: "success-portunus" },
      );
      setReadinessNote(null);
      onCaptured?.();
    });
  }

  function handleCancel() {
    if (state.status !== "waiting") return;
    const { captureId } = state;
    startTransition(async () => {
      await cancelCaptureAction(captureId);
      setState({ status: "idle" });
      setReadinessNote(null);
    });
  }

  function handleCheckReadiness() {
    if (state.status !== "waiting") return;
    const { captureId } = state;
    setReadinessNote(null);
    startTransition(async () => {
      const result = await checkCaptureReadinessAction(captureId, sourceId);
      setReadinessNote(
        result.ok
          ? result.data.ready
            ? `✓ ${result.data.note}`
            : `Not yet: ${result.data.note}`
          : result.error,
      );
    });
  }

  if (state.status === "waiting") {
    return (
      <div className="mt-2 rounded-md border border-theme-warn-border bg-theme-warn-bg p-3 text-sm text-theme-warn-fg">
        <p>
          A browser window opened — log in to {name}, then click
          &ldquo;I&rsquo;m done&rdquo;.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={handleFinish}
            disabled={isPending}
            className={actionButtonClass}
          >
            {isPending ? "Finishing…" : "I'm done"}
          </button>
          <button
            type="button"
            onClick={handleCancel}
            disabled={isPending}
            className={actionButtonClass}
          >
            {isPending ? "Cancelling…" : "Cancel"}
          </button>
          <button
            type="button"
            onClick={handleCheckReadiness}
            disabled={isPending}
            className={actionButtonClass}
          >
            {isPending ? "Checking…" : "Check if I'm ready"}
          </button>
        </div>
        {readinessNote && <p className="mt-2 text-xs">{readinessNote}</p>}
      </div>
    );
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={handleStart}
        disabled={isPending}
        aria-label={`${label} ${label === "Capture login" ? "for" : "to"} ${name}`}
        className={actionButtonClass}
      >
        {isPending ? "Opening browser…" : label}
      </button>
      {state.status === "success" && (
        <p className="text-xs text-theme-ok-fg">
          Captured — saved to {state.path}.
        </p>
      )}
      {state.status === "success-portunus" && (
        <p className="text-xs text-theme-ok-fg">Captured — stored in Portunus.</p>
      )}
      {state.status === "error" && (
        <p className="text-xs text-theme-err-fg">{state.message}</p>
      )}
    </div>
  );
}

/**
 * The one button on a "has stopped working" issue: sign in (then check by
 * itself), or check again. A success resolves the issue on the server.
 */
function OutageFixButton({ fix }: { fix: OutageFix }) {
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  function check() {
    setResult(null);
    startTransition(async () => {
      const outcome = await checkAgainAction(fix.sourceId, fix.channel);
      setResult(outcome.ok ? { ok: true, text: "✓ It is working again." } : { ok: false, text: `Still not working: ${outcome.error}` });
    });
  }

  return (
    <div className="mt-2">
      {fix.signInSourceId ? (
        <CaptureLoginAction sourceId={fix.signInSourceId} label="Sign in" name={fix.name} onCaptured={check} />
      ) : fix.connectPage ? (
        <Link href={fix.connectPage} className={`inline-block ${actionButtonClass}`}>Connect it again</Link>
      ) : (
        <button type="button" onClick={check} disabled={isPending} aria-label={`Check ${fix.name} again`} className={actionButtonClass}>
          {isPending ? "Checking…" : "Check again"}
        </button>
      )}
      {fix.signInSourceId && isPending && <p role="status" className="mt-2 text-xs text-theme-text-dim">Checking that it works…</p>}
      {result && (
        <p role={result.ok ? "status" : "alert"} className={`mt-2 text-xs ${result.ok ? "text-theme-ok-fg" : "text-theme-err-fg"}`}>
          {result.text}
        </p>
      )}
    </div>
  );
}

/** What a notification about a failing source opens: what happened, why it matters, and the one button. */
export function FocusedOutage({ issue, fix }: { issue: StoredIssue; fix: OutageFix }) {
  return (
    <section aria-label="Opened from your notification" className="rounded-xl border border-theme-err-border bg-theme-surface p-4">
      <h2 className="font-theme-heading text-lg font-semibold text-theme-text">{issue.title}</h2>
      <p className="mt-1 text-sm text-theme-text-dim">{issue.message}</p>
      <OutageFixButton fix={fix} />
    </section>
  );
}

/**
 * "Open browser to help clear it" / "Check if it looks cleared" / "I'm
 * done" — the verification co-pilot flow, only rendered for an open issue
 * whose title/context match `verificationContext()`. Session state
 * (`sessionId`) lives in this component only — closing/navigating away
 * loses it, same as every other in-memory Playwright session this repo
 * already has (session-capture.ts's own Capture Login UI has the same
 * property). "I'm done" always closes the session AND resolves the issue
 * together (finishCopilotSessionAction does both server-side); this
 * component just reflects that back by clearing local session state.
 */
const COPILOT_BUTTON =
  "rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-raised disabled:opacity-50";

type CopilotTarget =
  { kind: "source"; sourceId: string; blockedUrl: string } | { kind: "apply" };

function VerificationCopilot({
  issueId,
  target,
}: {
  issueId: string;
  target: CopilotTarget;
}) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState<string>(
    target.kind === "source" ? target.sourceId : "",
  );
  const [readinessNote, setReadinessNote] = useState<string | null>(null);

  function handleOpen() {
    setError(null);
    startTransition(async () => {
      if (target.kind === "apply") {
        const result = await openApplyCopilotAction(issueId);
        if (!result.ok) {
          setError(result.error);
          return;
        }
        setSourceId(result.data.sessionKey);
        setSessionId(result.data.sessionId);
        return;
      }
      const result = await openCopilotSessionAction(
        target.sourceId,
        target.blockedUrl,
      );
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setSessionId(result.data.sessionId);
    });
  }

  function handleCheck() {
    if (!sessionId) return;
    setError(null);
    setReadinessNote(null);
    startTransition(async () => {
      const result = await checkCopilotReadinessAction(sessionId, sourceId);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setReadinessNote(
        result.data.ready
          ? `Looks cleared: ${result.data.note}`
          : `Not yet: ${result.data.note}`,
      );
    });
  }

  function handleFinish(how: "requeue" | "sent" = "requeue") {
    if (!sessionId) return;
    setError(null);
    startTransition(async () => {
      if (target.kind === "apply") {
        const result = await finishApplyCopilotAction(sessionId, issueId, how);
        if (!result.ok) {
          setError(result.error);
          return;
        }
        setSessionId(null);
        setReadinessNote(result.data.note);
        return;
      }
      const result = await finishCopilotSessionAction(sessionId, issueId);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setSessionId(null);
      setReadinessNote(null);
    });
  }

  return (
    <div className="mt-2 flex flex-col gap-2 rounded-md bg-theme-surface-raised p-2">
      <div className="flex flex-wrap items-center gap-2">
        {!sessionId ? (
          <button
            type="button"
            onClick={handleOpen}
            disabled={isPending}
            className="rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-raised disabled:opacity-50"
          >
            {isPending ? "Opening…" : "Open browser to help clear it"}
          </button>
        ) : target.kind === "apply" ? (
          <>
            <button
              type="button"
              onClick={() => handleFinish("requeue")}
              disabled={isPending}
              className={COPILOT_BUTTON}
            >
              {isPending
                ? "Finishing…"
                : "Cleared it: put it back in the queue"}
            </button>
            <button
              type="button"
              onClick={() => handleFinish("sent")}
              disabled={isPending}
              className={COPILOT_BUTTON}
            >
              {isPending ? "Finishing…" : "I sent it myself"}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={handleCheck}
              disabled={isPending}
              className="rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-raised disabled:opacity-50"
            >
              {isPending ? "Checking…" : "Check if it looks cleared"}
            </button>
            <button
              type="button"
              onClick={() => handleFinish()}
              disabled={isPending}
              className="rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-raised disabled:opacity-50"
            >
              {isPending ? "Finishing…" : "I'm done"}
            </button>
          </>
        )}
      </div>
      {readinessNote && (
        <p className="text-xs text-theme-text-dim">{readinessNote}</p>
      )}
      {error && <p className="text-xs text-theme-err-fg">{error}</p>}
    </div>
  );
}

function IssueRow({
  issue,
  resolvable,
  captureEligibleSourceIds,
  outageFix,
}: {
  issue: StoredIssue;
  resolvable: boolean;
  captureEligibleSourceIds: Set<string>;
  outageFix?: OutageFix;
}) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function handleResolve() {
    setError(null);
    startTransition(async () => {
      const result = await resolveIssueAction(issue.id);
      if (!result.ok) setError(result.error);
    });
  }

  const stuck = issue.context?.kind === "stuck-application";
  const stuckGig = stuckGigKey(issue);
  const verification = resolvable && !stuck ? verificationContext(issue) : null;
  const sourceDownId = resolvable && !stuck ? issueSourceId(issue) : null;

  return (
    <div className="rounded-md border border-theme-surface-border p-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${SEVERITY_BADGE_CLASS[issue.severity]}`}
            >
              {issue.severity}
            </span>
            <span className="font-medium text-theme-text">{issue.title}</span>
          </div>
          <p className="mt-1 text-sm text-theme-text-dim">{issue.message}</p>
          <p className="mt-1 text-xs text-theme-text-dim">
            {issue.source} — raised {formatDate(issue.raisedAt)}
            {issue.resolvedAt && ` — resolved ${formatDate(issue.resolvedAt)}`}
          </p>
        </div>
        {resolvable && (
          <button
            type="button"
            onClick={handleResolve}
            disabled={isPending}
            aria-label={`Resolve “${issue.title}” for ${issueSubject(issue)}`}
            className="shrink-0 rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-raised disabled:opacity-50"
          >
            {isPending ? "Resolving…" : "Resolve"}
          </button>
        )}
      </div>
      {verification && (
        <VerificationCopilot
          issueId={issue.id}
          target={{ kind: "source", ...verification }}
        />
      )}
      {resolvable && stuckGig && (
        <div className="mt-3 flex items-center gap-2 text-xs text-theme-text-dim">
          <span>Work on it in T3:</span>
          <OpenInT3Link kind="gig" itemKey={stuckGig} label={`stuck application ${stuckGig}`} />
        </div>
      )}
      {resolvable && !stuck && isApplyVerification(issue) && (
        <VerificationCopilot issueId={issue.id} target={{ kind: "apply" }} />
      )}
      {sourceDownId && captureEligibleSourceIds.has(sourceDownId) && (
        <CaptureLoginAction sourceId={sourceDownId} />
      )}
      {sourceDownId && <RetryNowButton sourceId={sourceDownId} />}
      {resolvable && outageFix && <OutageFixButton fix={outageFix} />}
      {error && <p className="mt-2 text-xs text-theme-err-fg">{error}</p>}
    </div>
  );
}

export function IssuesClient({
  open,
  resolved,
  captureEligibleSourceIds,
  outageFixes = {},
}: {
  open: StoredIssue[];
  resolved: StoredIssue[];
  captureEligibleSourceIds: string[];
  outageFixes?: Record<string, OutageFix>;
}) {
  const [showResolved, setShowResolved] = useState(false);
  const eligibleIds = new Set(captureEligibleSourceIds);

  return (
    <div className="mt-4 flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        {groupIssues(open).map((entry) =>
          "items" in entry ? (
            <IssueGroup
              key={`group:${entry.title}`}
              title={entry.title}
              items={entry.items}
              captureEligibleSourceIds={eligibleIds}
              outageFixes={outageFixes}
            />
          ) : (
            <IssueRow
              key={entry.id}
              issue={entry}
              resolvable
              captureEligibleSourceIds={eligibleIds}
              outageFix={outageFixes[entry.id]}
            />
          ),
        )}
      </div>

      {resolved.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowResolved((v) => !v)}
            className="text-xs font-medium text-theme-text-dim hover:underline"
          >
            {showResolved ? "Hide" : "Show"} {resolved.length} resolved issue
            {resolved.length === 1 ? "" : "s"}
          </button>
          {showResolved && (
            <div className="mt-3 flex flex-col gap-3">
              {resolved.map((issue) => (
                <IssueRow
                  key={issue.id}
                  issue={issue}
                  resolvable={false}
                  captureEligibleSourceIds={eligibleIds}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
