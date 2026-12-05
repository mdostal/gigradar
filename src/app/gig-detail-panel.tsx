"use client";

// Row-by-row job detail browsing (product-review-followups epic,
// dashboard-redesign story, job-detail-row-browsing slice). Owner's own
// words: "we should be able to see and go through the jobs from row to row
// to see what we are getting into." A single flat table row is too
// cramped to actually read a JD in -- this is a slide-over that shows one
// gig in full, with Prev/Next stepping through whatever set of rows the
// dashboard's OWN table currently has active (the current pipeline tab +
// any manual filters/sort) -- dashboard-client.tsx passes that position
// down rather than this component re-deriving it, so there's exactly one
// place that owns filter/sort logic.
//
// statusChangeSection/draftSection/prepSection are rendered by the CALLER
// (dashboard-client.tsx's renderDraftSection()/renderPrepSection() and its
// inline status <select>) rather than reimplemented here -- same
// generatingKeys/prepByKey/etc. state as the table row for this exact gig,
// so acting on a gig from the panel can never drift out of sync with its
// row.
import { useEffect } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import type { StoredGig } from "@/lib/store";
import { useOpenExternalLink } from "@/lib/tauri/use-open-external-link";
import { ExternalLinkFeedbackToast } from "@/lib/tauri/external-link-feedback-toast";
import { resolveDisplayTier } from "./dashboard-filter";
import type { GateExplanation, GateRuleCheck } from "@/lib/matching/gate";
import { isProfileRule, OUTCOME_ICON } from "./gate-reasons";
import { formatDate, formatRate, OUTCOME_LABEL, STATUS_LABEL, TIER_BADGE_FALLBACK_STYLE, TIER_BADGE_STYLE } from "./dashboard-client";

function profileAssistHref(gig: StoredGig): string {
  const params = new URLSearchParams({ sourceId: gig.sourceId, gigUrl: gig.url, gigTitle: gig.title });
  if (["ateam", "catalant", "gofractional"].includes(gig.sourceId)) params.set("gigKey", gig.key);
  return `/profile-assist?${params.toString()}`;
}

export function GigDetailPanel({
  gig,
  position,
  onClose,
  onPrev,
  onNext,
  canPrev,
  canNext,
  statusChangeSection,
  draftSection,
  prepSection,
  groupId,
  gateCheck,
}: {
  gig: StoredGig;
  position: { index: number; total: number };
  onClose: () => void;
  onPrev: () => void;
  onNext: () => void;
  canPrev: boolean;
  canNext: boolean;
  statusChangeSection: ReactNode;
  draftSection: ReactNode;
  prepSection: ReactNode;
  /** remaining-cross-group-tier-leaks story. The `/[group]/gigs` route's own group id, threaded straight through from DashboardClient's own `groupId` prop -- resolveDisplayTier() uses it so the panel's tier badge shows THAT group's own verdict, mirroring dashboard-client.tsx's Tier column (PR #163) instead of the flat/primary-group `gig.tier`. Omitted on the unscoped `/gigs` giglist. */
  groupId?: string;
  /** gate-reasons-in-dashboard story. explainGate() for this gig against `groupLabel`'s own config (computed by DashboardClient). Omitted when no config could be read -- the section is then not rendered. */
  gateCheck?: { groupLabel: string; explanation: GateExplanation };
}) {
  // Escape closes; Left/Right steps Prev/Next -- the natural "flip through
  // a stack of listings" keys, matching the owner's own "go through the
  // jobs from row to row" framing. Ignored while focus is in a text input
  // (the status <select> doesn't count -- arrow keys on a closed <select>
  // change its OWN value, not this listener's concern) so typing in the
  // prep-packet `<details>` area or anywhere else with a text field never
  // fights this.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const isTextInput = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";
      if (isTextInput) return;
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft") onPrev();
      else if (e.key === "ArrowRight") onNext();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, onPrev, onNext]);

  const { openExternalLink, feedback: externalLinkFeedback, dismissFeedback: dismissExternalLinkFeedback } = useOpenExternalLink();
  const displayTier = resolveDisplayTier(gig, groupId);
  const tierStyle = displayTier ? TIER_BADGE_STYLE[displayTier] : TIER_BADGE_FALLBACK_STYLE;

  return (
    <div className="fixed inset-0 z-20 flex justify-end">
      {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- backdrop dismiss; Escape (handled above) is the keyboard-equivalent path */}
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={gig.title}
        className="relative flex h-full w-full max-w-2xl flex-col overflow-hidden border-l border-theme-surface-border bg-theme-surface shadow-xl"
      >
        <div className="flex items-start justify-between gap-3 border-b border-theme-surface-border px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="inline-flex rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ring-current/30"
                style={tierStyle}
              >
                {displayTier ?? "unrated"}
              </span>
              <span className="text-xs text-theme-text-dim">{gig.sourceId}</span>
              <span className="text-xs text-theme-text-dim">·</span>
              <span className="text-xs text-theme-text-dim">{STATUS_LABEL[gig.status]}</span>
            </div>
            <h2 className="mt-1 truncate font-theme-heading text-lg font-bold tracking-tight text-theme-text">{gig.title}</h2>
            {gig.company && <p className="text-sm text-theme-text-dim">{gig.company}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="shrink-0 rounded-md border border-theme-surface-border px-2 py-1 text-sm text-theme-text-dim hover:bg-theme-surface-raised"
          >
            ✕
          </button>
        </div>

        <div className="flex items-center justify-between gap-3 border-b border-theme-surface-border bg-theme-surface-raised px-5 py-2">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onPrev}
              disabled={!canPrev}
              className="rounded-md border border-theme-surface-border px-2 py-1 text-xs font-medium text-theme-text hover:bg-theme-surface disabled:opacity-40"
            >
              ← Prev
            </button>
            <button
              type="button"
              onClick={onNext}
              disabled={!canNext}
              className="rounded-md border border-theme-surface-border px-2 py-1 text-xs font-medium text-theme-text hover:bg-theme-surface disabled:opacity-40"
            >
              Next →
            </button>
          </div>
          <span className="text-xs text-theme-text-dim">
            {position.total === 0 ? "—" : `${position.index + 1} of ${position.total} in this view`}
          </span>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            <div>
              <dt className="text-xs font-medium text-theme-text-dim">Rate</dt>
              <dd className="font-theme-mono text-theme-text">{formatRate(gig.rate)}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-theme-text-dim">Weekly hours</dt>
              <dd className="text-theme-text">{gig.weeklyHours ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-theme-text-dim">Remote</dt>
              <dd className="text-theme-text">{gig.remote == null ? "—" : gig.remote ? "Yes" : "No"}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-theme-text-dim">First seen</dt>
              <dd className="text-theme-text">{formatDate(gig.firstSeen)}</dd>
            </div>
            {(gig.matchScore !== undefined || gig.boardMatchScore !== undefined) && (
              <div>
                <dt className="text-xs font-medium text-theme-text-dim">Match score</dt>
                <dd className="font-theme-mono text-theme-text">{gig.matchScore !== undefined ? gig.matchScore.toFixed(2) : "—"}</dd>
              </div>
            )}
            {gig.boardMatchScore !== undefined && (
              // PANT-1961: the board's own score, shown beside gigradar's; it never feeds the gate.
              <div title={`From the resume and preferences stored on ${gig.boardMatchSource ?? gig.sourceId}. It does not affect gigradar's gate or tier.`}>
                <dt className="text-xs font-medium text-theme-text-dim">{gig.boardMatchSource ?? gig.sourceId} match score</dt>
                <dd className="font-theme-mono text-theme-text">{Math.round(gig.boardMatchScore)}%</dd>
              </div>
            )}
            {gig.applyUrl && gig.applyUrl !== gig.url && /^https?:\/\//i.test(gig.applyUrl) && (
              <div className="col-span-2">
                <dt className="text-xs font-medium text-theme-text-dim">Employer application</dt>
                <dd className="truncate text-theme-text">
                  <a href={gig.applyUrl} target="_blank" rel="noopener noreferrer" className="underline">{gig.applyUrl}</a>
                </dd>
              </div>
            )}
          </dl>

          {gateCheck && <GateCheckSection groupLabel={gateCheck.groupLabel} explanation={gateCheck.explanation} />}

          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1">
            {/* tauri-shell-open-external-links story. Kept as a real `<a href>` (accessible
                role="link", degrades gracefully, middle-click/right-click "open in new tab"
                still works) but the click is intercepted so the packaged app can go through
                tauri-plugin-shell's `open` command instead of `target="_blank"`, which does not
                reliably shell out from a Tauri webview -- see src/lib/tauri/open-external.ts
                for why (falls back to window.open in the browser/Electron runtimes). */}
            <a
              href={gig.url}
              onClick={(e) => {
                e.preventDefault();
                openExternalLink(gig.url);
              }}
              className="text-sm font-medium text-theme-text underline underline-offset-2 hover:no-underline"
            >
              {gig.sourceId === "fractionus" ? "Open listing to apply ↗" : "Open original listing ↗"}
            </a>
            {gig.sourceId !== "fractionus" && (
              <Link
                href={profileAssistHref(gig)}
                className="text-sm font-medium text-theme-accent underline underline-offset-2 hover:no-underline"
              >
                Apply with profile assist →
              </Link>
            )}
          </div>

          {gig.description ? (
            <div className="mt-4 whitespace-pre-wrap rounded-md border border-theme-surface-border bg-theme-surface-raised/40 p-3 text-sm text-theme-text">
              {gig.description}
            </div>
          ) : (
            <p className="mt-4 text-sm text-theme-text-dim">No description captured for this listing -- see the original.</p>
          )}

          <div className="mt-5 flex flex-col gap-4 border-t border-theme-surface-border pt-4">
            <div>
              <p className="mb-1 text-xs font-medium text-theme-text-dim">Status</p>
              {statusChangeSection}
              {gig.outcomeReason && (
                <p className="mt-1 text-xs text-theme-text-dim">
                  {OUTCOME_LABEL[gig.outcomeReason]}
                  {gig.outcomeNote && <> — {gig.outcomeNote}</>}
                </p>
              )}
            </div>
            {draftSection && (
              <div>
                <p className="mb-1 text-xs font-medium text-theme-text-dim">Draft</p>
                {draftSection}
              </div>
            )}
            <div>
              <p className="mb-1 text-xs font-medium text-theme-text-dim">Prep</p>
              {prepSection}
            </div>
          </div>
        </div>
      </div>

      <ExternalLinkFeedbackToast feedback={externalLinkFeedback} onDismiss={dismissExternalLinkFeedback} />
    </div>
  );
}

const OUTCOME_CLASS: Record<GateRuleCheck["outcome"], string> = {
  pass: "text-emerald-600",
  fail: "text-red-600",
  skipped: "text-theme-text-dim",
  info: "text-theme-text-dim",
};

function GateRuleRow({ rule }: { rule: GateRuleCheck }) {
  return (
    <li className="flex gap-2" data-rule-id={rule.id} data-outcome={rule.outcome}>
      <span aria-hidden className={`w-3 shrink-0 font-theme-mono ${OUTCOME_CLASS[rule.outcome]}`}>
        {OUTCOME_ICON[rule.outcome]}
      </span>
      <span className="min-w-0">
        <span className="font-medium text-theme-text">{rule.label}</span>
        <span className="sr-only"> ({rule.outcome})</span>
        <span className="text-theme-text-dim"> — {rule.reason}</span>
      </span>
    </li>
  );
}

/**
 * gate-reasons-in-dashboard story. Every rule gate() checked for this gig,
 * pass or fail, with its concrete reason -- rendered straight from
 * explainGate()'s rule list (config-driven: one row per configured
 * engagement profile, fresh/remote only when enabled), never a fixed list.
 */
function GateCheckSection({ groupLabel, explanation }: { groupLabel: string; explanation: GateExplanation }) {
  const profileRules = explanation.rules.filter(isProfileRule);
  const otherRules = explanation.rules.filter((r) => !isProfileRule(r));
  const engagementRule = otherRules.find((r) => r.id === "engagement-type");
  const restRules = otherRules.filter((r) => r.id !== "engagement-type");
  return (
    <section aria-label="Gate check" className="mt-4 rounded-md border border-theme-surface-border p-3 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-theme-text-dim">Gate check · {groupLabel}</h3>
        <span className={`text-xs font-semibold ${explanation.pass ? "text-emerald-600" : "text-red-600"}`}>
          {explanation.pass ? "Passed" : "Didn't pass"}
        </span>
      </div>
      <ul className="mt-2 flex flex-col gap-1">
        {engagementRule && <GateRuleRow rule={engagementRule} />}
        {profileRules.length > 0 && (
          <li>
            <p className="text-xs text-theme-text-dim">Engagement profiles (any one must clear)</p>
            <ul className="mt-1 flex flex-col gap-1 pl-3">
              {profileRules.map((r) => (
                <GateRuleRow key={r.id} rule={r} />
              ))}
            </ul>
          </li>
        )}
        {restRules.map((r) => (
          <GateRuleRow key={r.id} rule={r} />
        ))}
      </ul>
    </section>
  );
}
