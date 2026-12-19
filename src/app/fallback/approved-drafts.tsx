"use client";

import { useState, useTransition } from "react";
import { markSubmittedAction } from "../drafts/actions";
import { OpenInT3Link } from "../open-in-t3-link";

export interface ApprovedDraftItem {
  gigKey: string;
  title: string;
  company?: string;
  url: string;
  approvedAt: string | null;
  /** The copy-ready text (`formatCopyReadyDraft()`): cover message, then any Q/A pairs. */
  copyText: string;
}

/**
 * Approved drafts, read-only, with the one write the fallback page keeps:
 * "Mark submitted" (the user applied by hand). Editing, approving and
 * rejecting drafts happen in T3.
 */
export function ApprovedDrafts({ items }: { items: ApprovedDraftItem[] }) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  if (items.length === 0) {
    return (
      <p className="mt-3 text-sm text-theme-text-dim">
        No approved drafts waiting. Ask your assistant to show drafts for review (
        <code className="font-theme-mono text-theme-text">list_drafts</code>); each one you approve lands here, ready to copy.
      </p>
    );
  }

  function markSubmitted(gigKey: string) {
    setError(null);
    startTransition(async () => {
      const result = await markSubmittedAction(gigKey);
      if (!result.ok) setError(result.error);
    });
  }

  async function copy(item: ApprovedDraftItem) {
    try {
      await navigator.clipboard.writeText(item.copyText);
      setCopiedKey(item.gigKey);
    } catch {
      setError("Could not copy. Select the text and copy it by hand.");
    }
  }

  return (
    <div className="mt-3 flex flex-col gap-3">
      {error && (
        <div role="alert" className="rounded-md border border-theme-err-border bg-theme-err-bg p-3 text-sm text-theme-err-fg">
          {error}
        </div>
      )}
      {items.map((item) => (
        <article key={item.gigKey} className="rounded-lg border border-theme-surface-border bg-theme-surface p-4">
          <div className="flex flex-wrap items-center gap-2">
            <a href={item.url} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 truncate font-medium text-theme-text hover:underline">
              {item.title}
            </a>
            {item.company && <span className="text-sm text-theme-text-dim">{item.company}</span>}
            <OpenInT3Link kind="draft" itemKey={item.gigKey} label={item.title} />
          </div>
          <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-theme-surface-raised p-3 font-theme-mono text-xs text-theme-text">
            {item.copyText}
          </pre>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => copy(item)}
              className="rounded-md border border-theme-surface-border px-3 py-1.5 text-sm text-theme-text hover:bg-theme-surface-raised"
            >
              {copiedKey === item.gigKey ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => markSubmitted(item.gigKey)}
              className="rounded-md border border-brand-accent bg-brand-accent px-3 py-1.5 text-sm font-medium text-theme-accent-ink hover:bg-brand-accent/90 disabled:opacity-50"
            >
              Mark submitted
            </button>
          </div>
        </article>
      ))}
    </div>
  );
}
