"use client";

import { generateDraftAction } from "../actions";
import { setDraftResumeAction } from "./actions";
import { useState, useTransition } from "react";
import { editedApplicationWording } from "@/lib/content/review";
import type { DraftStatus } from "@/lib/store";
import type { DraftContent, DraftFormat } from "@/lib/types";
import { markSubmittedAction, saveDraftVoiceExemplarAction, setDraftStatusAction, updateDraftContentAction } from "./actions";
import { bulkMarkAppliedElsewhereAction } from "../actions";
import { DRAFT_STATUS_TABS, filterDrafts, formatCopyReadyDraft, type DraftListItem, type DraftStatusFilter } from "./drafts-filter";
import { ContextualChatTrigger } from "../contextual-chat/contextual-chat-trigger";
import { formatRate, TIER_BADGE_FALLBACK_STYLE, TIER_BADGE_STYLE } from "../dashboard-client";
import { KNOWN_SOURCES } from "@/lib/sources/origins";
import { useOpenExternalLink } from "@/lib/tauri/use-open-external-link";
import { ExternalLinkFeedbackToast } from "@/lib/tauri/external-link-feedback-toast";

/** id -> display label, built once from the same registry the setup wizard/Capture Login already read from (status-strip.ts's own precedent) — never a second, hand-typed copy. Falls back to the raw id (upper-cased) for a source not in the registry (a hand-added custom-llm/gmail-digest source). */
const SOURCE_LABEL: ReadonlyMap<string, string> = new Map(KNOWN_SOURCES.map((s) => [s.id, s.label]));
function sourceLabel(sourceId: string): string {
  return SOURCE_LABEL.get(sourceId) ?? sourceId.toUpperCase();
}

const STATUS_TAB_LABEL: Record<DraftStatusFilter, string> = {
  all: "All",
  draft: "Draft",
  approved: "Approved",
  rejected: "Rejected",
  submitted: "Submitted",
  // Not in DRAFT_STATUS_TABS (drafts-filter.ts) -- 'submitting' is a brief,
  // internal-only in-flight state (graduated-auto-fire-trust epic), not a
  // tab a user picks. Still required here for Record<DraftStatusFilter,
  // string>'s exhaustiveness now that DraftStatus includes it.
  submitting: "Submitting…",
};

const STATUS_BADGE_CLASS: Record<DraftStatus, string> = {
  draft: "bg-slate-100 text-slate-700 ring-1 ring-inset ring-slate-300",
  approved: "bg-blue-100 text-blue-800 ring-1 ring-inset ring-blue-300",
  rejected: "bg-red-100 text-red-800 ring-1 ring-inset ring-red-300",
  submitted: "bg-green-100 text-green-800 ring-1 ring-inset ring-green-300",
  submitting: "bg-amber-100 text-amber-800 ring-1 ring-inset ring-amber-300",
};

// platform-aware-application-drafting epic: the field is still literally
// named `coverText` regardless of format (DraftContent.format's own doc
// comment in types.ts explains why — never renamed), so the review UI's
// job is just to relabel what's already there per the real platform's
// application UX, not restructure the layout.
const FORMAT_LABEL: Record<DraftFormat, string> = {
  "cover-letter": "Cover message",
  proposal: "Proposal",
  "why-fit": "Why you're a fit",
  "form-fields": "Statement (optional — this platform is mostly short-answer questions)",
};

function tabClass(active: boolean): string {
  return [
    "rounded-md border px-3 py-1.5 text-sm font-medium transition-colors",
    active
      ? "border-slate-900 bg-slate-900 text-white"
      : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50",
  ].join(" ");
}

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/**
 * One draft's review card. Content is only ever editable while `status ===
 * "draft"` — matching updateDraftContentAction()'s own server-side
 * enforcement (src/app/drafts/actions.ts), not just a UI convention: once
 * approved/rejected/submitted, the content shown is read-only.
 *
 * The copy-ready draft + "Mark submitted" action only appear once `status`
 * is `"approved"` (or, for reference, `"submitted"`) — per this story's
 * acceptance criteria ("once approved: ... a copy-ready draft ... appear[s],
 * and a 'Mark submitted' action becomes available").
 *
 * The "Open the real job listing" link, however, is shown for a draft in
 * ANY status (drafts-page-open-posting-link-for-all-statuses story,
 * real-usability-verification-and-fixes epic). It used to be folded into
 * the same approved/submitted-only block above, but git history
 * (e8f8cc3, the original draft-review-ui implementation) shows that was
 * never a deliberate stale-listing safeguard -- it was just how the
 * original two-phase (edit-while-draft / act-once-approved) structure
 * happened to group things, the same oversight fa9404c already fixed once
 * for rate/tier/source ("surface ... on every draft card, not hidden
 * behind approval"). The owner's real data is 17 drafts, ALL status
 * 'draft' -- gating this link behind approval hid it from 100% of real
 * drafts, for no real reason: a not-yet-reviewed posting is exactly when
 * opening the original listing matters most.
 */
function DraftCard({ item, checked, onToggleChecked }: { item: DraftListItem; checked: boolean; onToggleChecked: () => void }) {
  const [coverText, setCoverText] = useState(item.content.coverText);
  const [answers, setAnswers] = useState(item.content.answers);
  const [isChangingResume, startResumeTransition] = useTransition();
  const [exemplarId, setExemplarId] = useState<string | null>(null);
  const [isSavingExemplar, startExemplarTransition] = useTransition();
  const [isSaving, startSaveTransition] = useTransition();
  const [isTransitioning, startStatusTransition] = useTransition();
  const [isSubmitting, startSubmitTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const { openExternalLink, feedback: externalLinkFeedback, dismissFeedback: dismissExternalLinkFeedback } = useOpenExternalLink();

  const format = item.content.format ?? "cover-letter";
  const editedContent: DraftContent = { coverText, answers, format };

  function changeResume(resumeId: string) {
    setError(null);
    startResumeTransition(async () => {
      const result = await setDraftResumeAction(item.gigKey, resumeId || null);
      if (!result.ok) setError(result.error);
    });
  }

  function regenerateForResume() {
    setError(null);
    startResumeTransition(async () => {
      const result = await generateDraftAction(item.gigKey);
      if (!result.ok) setError(result.error);
    });
  }
  const changed = coverText !== item.content.coverText || JSON.stringify(answers) !== JSON.stringify(item.content.answers);
  const grounding = item.content.grounding;

  function handleSave() {
    setError(null);
    startSaveTransition(async () => {
      const result = await updateDraftContentAction(item.gigKey, editedContent);
      if (!result.ok) setError(result.error);
    });
  }

  function handleSetStatus(status: "approved" | "rejected") {
    setError(null);
    startStatusTransition(async () => {
      const result = await setDraftStatusAction(item.gigKey, status);
      if (!result.ok) setError(result.error);
    });
  }

  function handleSaveExemplar() {
    setError(null);
    startExemplarTransition(async () => {
      const result = await saveDraftVoiceExemplarAction(item.gigKey, item.content);
      if (result.ok) setExemplarId(result.data.id);
      else setError(result.error);
    });
  }

  function handleMarkSubmitted() {
    setError(null);
    startSubmitTransition(async () => {
      const result = await markSubmittedAction(item.gigKey);
      if (!result.ok) setError(result.error);
    });
  }

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(formatCopyReadyDraft(item.content));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("gigradar drafts: could not copy to clipboard — copy the text below manually.");
    }
  }

  const showApprovedView = item.status === "approved" || item.status === "submitted";

  return (
    <div className="group rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-medium text-slate-900">{item.gigTitle}</p>
          <p className="text-sm text-slate-500">{item.gigCompany ?? "—"}</p>
        </div>
        <div className="flex items-center gap-1.5">
          <input type="checkbox" aria-label={`Select ${item.gigTitle}`} checked={checked} onChange={onToggleChecked} />
          <ContextualChatTrigger kind="draft" itemKey={item.gigKey} label={item.gigTitle} />
          <span
            className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_BADGE_CLASS[item.status]}`}
          >
            {item.status}
          </span>
        </div>
      </div>

      {/* drafts-gig-context-surfacing story: always visible, not gated
          behind approval status — the whole point is having this BEFORE
          deciding approve/reject on a handful of near-identical drafts.

          drafts-page-group-context story: `item.matchedGroups` is only ever
          non-empty with 2+ groups configured (see
          resolveDraftMatchedGroups(), drafts-filter.ts) — a single-group
          install always falls through to the original flat tier badge
          below, byte-identical to before this story. With 2+ groups, each
          group this gig actually matched gets its OWN labeled badge with
          its OWN tier, instead of one ambiguous flat/primary badge that can
          disagree with the group that actually triggered this draft. */}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
        {item.matchedGroups.length > 0 ? (
          item.matchedGroups.map((group) => (
            <span
              key={group.id}
              title={group.label}
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ring-1 ring-inset ring-current/30"
              style={group.tier ? TIER_BADGE_STYLE[group.tier] : TIER_BADGE_FALLBACK_STYLE}
            >
              <span className="max-w-[10rem] truncate">{group.label}</span>
              <span>{group.tier ?? "unrated"}</span>
            </span>
          ))
        ) : (
          <span
            className="inline-flex rounded-full px-2 py-0.5 font-medium ring-1 ring-inset ring-current/30"
            style={item.gigTier ? TIER_BADGE_STYLE[item.gigTier] : TIER_BADGE_FALLBACK_STYLE}
          >
            {item.gigTier ?? "unrated"}
          </span>
        )}
        <span className="font-mono text-slate-500">{formatRate(item.gigRate)}</span>
        <span className="rounded border border-slate-200 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-slate-500">
          {sourceLabel(item.gigSourceId)}
        </span>
      </div>

      <p className="mt-1 text-xs text-slate-400">
        Generated {formatDate(item.generatedAt)}
        {item.approvedAt && ` · Approved ${formatDate(item.approvedAt)}`}
        {item.submittedAt && ` · Submitted ${formatDate(item.submittedAt)}`}
      </p>

      {item.resumeChoice && (
        <div className="my-3 space-y-1 text-sm text-slate-700">
          {item.status !== "submitted" && (
            <>
              <p>Chosen resume · {item.resumeChoice.label ?? "None"}</p>
              <p>{item.resumeChoice.reason}</p>
            </>
          )}
          <p>Draft resume · {item.resumes?.find((resume) => resume.id === item.content.resumeId)?.label ?? item.content.resumeId ?? "None"}</p>
          {item.content.resumeReason && item.content.resumeReason !== item.resumeChoice.reason && <p>{item.content.resumeReason}</p>}
          {item.status !== "submitted" && item.status !== "submitting" && (
            <>
              <label className="flex max-w-sm flex-col">
                Resume override
                <select className="rounded border border-slate-300 p-1" value={item.resumeOverrideId ?? ""} disabled={isChangingResume}
                  onChange={(event) => changeResume(event.target.value)}>
                  <option value="">Use resume rules</option>
                  {item.resumeOverrideId && !item.resumes?.some((resume) => resume.id === item.resumeOverrideId) && (
                    <option value={item.resumeOverrideId}>Missing resume</option>
                  )}
                  {item.resumes?.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              {item.resumeChoice.resumeId && item.resumeChoice.resumeId !== item.content.resumeId && (
                <button type="button" className="underline" disabled={isChangingResume} onClick={regenerateForResume}>
                  {isChangingResume ? "Saving…" : "Regenerate with chosen resume"}
                </button>
              )}
            </>
          )}
        </div>
      )}
      {/* drafts-page-open-posting-link-for-all-statuses story: shown for a
          draft in ANY status, not just approved/submitted -- see this
          component's own doc comment above for why the old status gate
          was removed. Wired through useOpenExternalLink() (real
          success/error feedback via ExternalLinkFeedbackToast below),
          never a fire-and-forget click. */}
      <p className="mt-2">
        <a
          href={item.gigUrl}
          onClick={(e) => {
            e.preventDefault();
            openExternalLink(item.gigUrl);
          }}
          className="text-sm font-medium text-blue-700 hover:underline"
        >
          Open the real job listing ↗
        </a>
      </p>

      {grounding && (
        <details className="mt-3 rounded border border-slate-200 p-3 text-sm" open={changed || grounding.warnings.length > 0 || undefined}>
          <summary className="cursor-pointer font-medium">
            Draft sources and review{grounding.warnings.length > 0 ? ` · ${grounding.warnings.length} flagged` : ""}
          </summary>
          {changed ? <p className="mt-2">Review pending for your edits.</p> : (
            <div className="mt-2 space-y-2">
              {grounding.voiceIds.length > 0 && <p>Voice examples {grounding.voiceIds.map((id) => (
                <a className="mr-2 text-blue-700 underline" key={id} href={`/content#${id}`}>{id}</a>
              ))}</p>}
              {grounding.citations.map(({ question, sentence, ids }, index) => (
                <p key={index}>
                  {question && <strong>{question} </strong>}{sentence}{" "}
                  {ids.map((id) => grounding.evidenceIds.includes(id) ? (
                    <a className="mr-2 text-blue-700 underline" key={id} href={`/content#${id}`}>{id}</a>
                  ) : <span className="mr-2 font-medium" key={id}>{id}</span>)}
                </p>
              ))}
              {grounding.warnings.map(({ question, sentence, reason }, index) => (
                <p className="text-amber-900" key={index}>
                  <strong>{reason === "edited" ? "Review pending for saved edits." :
                    reason === "verbatim" ? "Check verbatim reuse." : "Source unavailable or unverified."}</strong>{" "}
                  {question && `${question} · `}{sentence}
                </p>
              ))}
            </div>
          )}
        </details>
      )}

      {item.status === "draft" ? (
        <div className="mt-3 flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-sm text-slate-700">
            {FORMAT_LABEL[format]}
            <textarea
              value={coverText}
              onChange={(e) => setCoverText(e.target.value)}
              rows={8}
              aria-label={`${FORMAT_LABEL[format]} for ${item.gigTitle}`}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-slate-500 focus:outline-none"
            />
          </label>

          {Object.entries(answers).map(([question, answer]) => (
            <label key={question} className="flex flex-col gap-1 text-sm text-slate-700">
              {question}
              <textarea
                value={answer}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [question]: e.target.value }))}
                rows={3}
                aria-label={`Answer to "${question}" for ${item.gigTitle}`}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-slate-500 focus:outline-none"
              />
            </label>
          ))}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={isSaving || isTransitioning}
              onClick={handleSave}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              {isSaving ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              disabled={isTransitioning || isSaving || changed}
              onClick={() => handleSetStatus("approved")}
              className="rounded-md border border-blue-300 bg-blue-50 px-3 py-1.5 text-sm font-medium text-blue-800 hover:bg-blue-100 disabled:opacity-50"
            >
              Approve
            </button>
            <button
              type="button"
              disabled={isTransitioning || isSaving}
              onClick={() => handleSetStatus("rejected")}
              className="rounded-md border border-red-300 bg-red-50 px-3 py-1.5 text-sm font-medium text-red-800 hover:bg-red-100 disabled:opacity-50"
            >
              Reject
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-3">
          <p className="whitespace-pre-wrap text-sm text-slate-700">{item.content.coverText}</p>
          {Object.entries(item.content.answers).map(([question, answer]) => (
            <div key={question} className="text-sm text-slate-700">
              <p className="font-medium text-slate-500">{question}</p>
              <p className="whitespace-pre-wrap">{answer}</p>
            </div>
          ))}

          {item.status === "rejected" && (
            <div>
              <button
                type="button"
                disabled={isTransitioning}
                onClick={() => handleSetStatus("approved")}
                className="rounded-md border border-blue-300 bg-blue-50 px-3 py-1.5 text-sm font-medium text-blue-800 hover:bg-blue-100 disabled:opacity-50"
              >
                Approve anyway
              </button>
            </div>
          )}

          {showApprovedView && Boolean(editedApplicationWording(item.content)) && (
            exemplarId ? (
              <a href={`/content#${exemplarId}`} className="text-sm text-blue-800 underline">View saved voice exemplar</a>
            ) : (
              <button
                type="button"
                onClick={handleSaveExemplar}
                disabled={isSavingExemplar}
                className="self-start rounded-md border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-50"
              >
                {isSavingExemplar ? "Saving…" : "Add to content library as a voice exemplar"}
              </button>
            )
          )}

          {showApprovedView && (
            <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
              <div>
                <p className="text-xs font-medium text-slate-500">Copy-ready draft</p>
                <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded-md border border-slate-200 bg-white p-2 text-sm text-slate-900">
                  {formatCopyReadyDraft(item.content)}
                </pre>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="mt-2 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  {copied ? "Copied!" : "Copy to clipboard"}
                </button>
              </div>

              {item.status === "approved" && (
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleMarkSubmitted}
                  className="mt-3 rounded-md border border-green-300 bg-green-50 px-3 py-1.5 text-sm font-medium text-green-800 hover:bg-green-100 disabled:opacity-50"
                >
                  {isSubmitting ? "Marking submitted…" : "Mark submitted"}
                </button>
              )}
              {item.status === "submitted" && (
                <p className="mt-3 text-sm font-medium text-green-800">Submitted — the gig is now marked "applied".</p>
              )}
            </div>
          )}
        </div>
      )}

      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      <ExternalLinkFeedbackToast feedback={externalLinkFeedback} onDismiss={dismissExternalLinkFeedback} />
    </div>
  );
}

/** The /drafts page's interactive shell: status tabs + a list of DraftCards. */
export function DraftsClient({ items }: { items: DraftListItem[] }) {
  const [status, setStatus] = useState<DraftStatusFilter>("all");
  const filtered = filterDrafts(items, status);

  // mark-applied-elsewhere-bulk-action story: same manual-reconciliation
  // fallback as the giglist's checkbox column (dashboard-client.tsx),
  // operating on gigKey directly -- bulkMarkAppliedElsewhereAction() takes
  // real gig keys, and every DraftListItem already carries one.
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(new Set());
  const [bulkPending, startBulkTransition] = useTransition();
  const [bulkError, setBulkError] = useState<string | null>(null);

  function toggleChecked(gigKey: string) {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(gigKey)) next.delete(gigKey);
      else next.add(gigKey);
      return next;
    });
  }

  function handleBulkMarkAppliedElsewhere() {
    setBulkError(null);
    const keys = [...checkedKeys];
    startBulkTransition(async () => {
      const result = await bulkMarkAppliedElsewhereAction(keys);
      if (!result.ok) {
        setBulkError(result.error);
        return;
      }
      if (result.data.errors.length > 0) {
        setBulkError(`${result.data.updated} marked applied; ${result.data.errors.length} failed (${result.data.errors.map((e) => e.message).join("; ")})`);
      }
      setCheckedKeys(new Set());
    });
  }

  return (
    <div className="mt-6 flex flex-col gap-4">
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Filter by draft status">
        {DRAFT_STATUS_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={status === tab}
            className={tabClass(status === tab)}
            onClick={() => setStatus(tab)}
          >
            {STATUS_TAB_LABEL[tab]}
          </button>
        ))}
      </div>

      <p className="text-sm text-slate-500">
        {filtered.length} of {items.length} draft{items.length === 1 ? "" : "s"}
      </p>

      {checkedKeys.size > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm">
          <span className="font-mono text-slate-500">{checkedKeys.size} selected</span>
          <button
            type="button"
            disabled={bulkPending}
            onClick={handleBulkMarkAppliedElsewhere}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {bulkPending ? "Marking…" : "Mark as applied elsewhere"}
          </button>
          <button type="button" onClick={() => setCheckedKeys(new Set())} className="text-xs font-medium text-slate-500 hover:underline">
            Clear selection
          </button>
          {bulkError && <span className="text-xs text-red-600">{bulkError}</span>}
        </div>
      )}

      <div className="flex flex-col gap-4">
        {filtered.map((item) => (
          <DraftCard key={`${item.gigKey}:${item.generatedAt}:${item.content.resumeId ?? ""}`} item={item} checked={checkedKeys.has(item.gigKey)} onToggleChecked={() => toggleChecked(item.gigKey)} />
        ))}
        {filtered.length === 0 && <p className="text-center text-slate-400">No drafts match the current filter.</p>}
      </div>
    </div>
  );
}
