"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import type {
  StoredWorkboardEvent,
  StoredWorkboardItem,
  StoredWorkboardWidget,
  WorkboardCategory,
  WorkboardOwner,
  WorkboardPriority,
  WorkboardStatus,
  WorkboardSummary,
  WorkboardWidgetType,
} from "@/lib/store/workboard";
import {
  createQuickTaskAction,
  deleteWorkboardItemAction,
  deleteWorkboardWidgetAction,
  toggleWidgetPinnedAction,
  updateWidgetPayloadAction,
  updateWorkboardItemStatusAction,
} from "./actions";
import {
  DEFAULT_RADAR_THEME_VARS,
  THEME_CSS_VAR_NAMES,
  buildSandboxedWidgetSrcDoc,
  parseDetailsBlocks,
  safeExternalUrl,
} from "./widget-sandbox";

export type WorkboardTab = "queue" | "drafts" | "custom" | "shipped";

const PRIORITY_STYLE: Record<WorkboardPriority, string> = {
  urgent: "border-theme-err-border bg-theme-err-bg text-theme-err-fg",
  high: "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg",
  normal: "border-theme-info-border bg-theme-info-bg text-theme-info-fg",
  low: "border-theme-muted-border bg-theme-muted-bg text-theme-muted-fg",
};

const STATUS_STYLE: Record<WorkboardStatus, string> = {
  open: "border-theme-info-border bg-theme-info-bg text-theme-info-fg",
  in_progress: "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg",
  waiting: "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg",
  approved: "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg",
  sent: "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg",
  done: "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg",
  skipped: "border-theme-muted-border bg-theme-muted-bg text-theme-muted-fg",
};

const OWNER_LABEL: Record<WorkboardOwner, string> = {
  mathew: "Mathew",
  assistant: "Assistant",
  agent: "AI Agent",
};

const CATEGORY_LABEL: Record<WorkboardCategory, string> = {
  action: "Action",
  draft: "Draft",
  follow_up: "Follow-up",
  grant: "Grant",
  infra: "Infra",
  completed: "Completed",
};

const WIDGET_TYPE_LABEL: Record<WorkboardWidgetType, string> = {
  checklist: "Checklist",
  "email-draft": "Email Draft",
  "calendar-strip": "Calendar Strip",
  "metric-grid": "Metric Grid",
  "collapsible-doc": "Collapsible Doc",
  "custom-html": "Custom HTML/JS",
};

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asString(val: unknown): string {
  return typeof val === "string" ? val : "";
}

function asStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((v) => (typeof v === "string" ? v : "")).filter(Boolean);
  }
  if (typeof val === "string" && val.trim()) return [val.trim()];
  return [];
}

/** Reads GigRadar's live computed CSS custom properties so sandboxed custom-html widgets match the active theme. */
function useActiveThemeVars(): Record<string, string> {
  const [vars, setVars] = useState<Record<string, string>>(DEFAULT_RADAR_THEME_VARS);

  useEffect(() => {
    const readVars = () => {
      const style = window.getComputedStyle(document.documentElement);
      const next: Record<string, string> = {};
      for (const name of THEME_CSS_VAR_NAMES) {
        const val = style.getPropertyValue(name).trim();
        if (val) next[name] = val;
      }
      setVars((prev) => {
        const merged = { ...DEFAULT_RADAR_THEME_VARS, ...next };
        const changed = THEME_CSS_VAR_NAMES.some((k) => prev[k] !== merged[k]);
        return changed ? merged : prev;
      });
    };

    readVars();
    const observer = new MutationObserver(readVars);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-mode", "class", "style"],
    });
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    mq?.addEventListener?.("change", readVars);
    return () => {
      observer.disconnect();
      mq?.removeEventListener?.("change", readVars);
    };
  }, []);

  return vars;
}

/** Renders inline markdown tokens (`**bold**`, `` `code` ``, `[label](url)`) safely as React nodes. */
function InlineFormattedText({ text }: { text: string }) {
  const parts: Array<{ type: "text" | "bold" | "code" | "link"; value: string; href?: string }> = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push({ type: "text", value: text.slice(lastIdx, match.index) });
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push({ type: "bold", value: token.slice(2, -2) });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push({ type: "code", value: token.slice(1, -1) });
    } else {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      const safeHref = linkMatch?.[2] ? safeExternalUrl(linkMatch[2]) : null;
      if (linkMatch?.[1] && safeHref) {
        parts.push({ type: "link", value: linkMatch[1], href: safeHref });
      } else {
        parts.push({ type: "text", value: token });
      }
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    parts.push({ type: "text", value: text.slice(lastIdx) });
  }

  return (
    <>
      {parts.map((part, idx) => {
        if (part.type === "bold") {
          return (
            <strong key={idx} className="font-semibold text-theme-text">
              {part.value}
            </strong>
          );
        }
        if (part.type === "code") {
          return (
            <code
              key={idx}
              className="rounded border border-theme-surface-border bg-theme-surface-raised px-1 py-0.5 font-theme-mono text-xs text-theme-text"
            >
              {part.value}
            </code>
          );
        }
        if (part.type === "link" && part.href) {
          return (
            <a
              key={idx}
              href={part.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-theme-accent underline underline-offset-2 hover:opacity-80"
            >
              {part.value}
            </a>
          );
        }
        return <span key={idx}>{part.value}</span>;
      })}
    </>
  );
}

/** Clean structured details renderer — turns markdown notes into scannable blocks, never a raw wall of text. */
function StructuredDetailsView({ content }: { content: string }) {
  const blocks = useMemo(() => parseDetailsBlocks(content), [content]);
  if (blocks.length === 0) return null;

  return (
    <div className="space-y-2.5 text-sm text-theme-text-dim">
      {blocks.map((block, idx) => {
        if (block.kind === "heading") {
          return (
            <h4
              key={idx}
              className="font-theme-heading text-xs font-semibold uppercase tracking-wide text-theme-text"
            >
              {block.text}
            </h4>
          );
        }
        if (block.kind === "kv") {
          return (
            <dl
              key={idx}
              className="grid gap-x-4 gap-y-1 rounded border border-theme-surface-border bg-theme-surface p-2.5 text-xs sm:grid-cols-2"
            >
              {block.entries.map((entry, eIdx) => (
                <div key={eIdx} className="flex flex-wrap gap-1.5">
                  <dt className="font-semibold text-theme-text">{entry.label}:</dt>
                  <dd className="text-theme-text-dim">
                    <InlineFormattedText text={entry.value} />
                  </dd>
                </div>
              ))}
            </dl>
          );
        }
        if (block.kind === "list") {
          const Tag = block.ordered ? "ol" : "ul";
          return (
            <Tag
              key={idx}
              className={`space-y-1 pl-5 text-xs text-theme-text-dim ${
                block.ordered ? "list-decimal" : "list-disc"
              }`}
            >
              {block.items.map((item, iIdx) => (
                <li key={iIdx}>
                  <InlineFormattedText text={item} />
                </li>
              ))}
            </Tag>
          );
        }
        if (block.kind === "code") {
          return (
            <pre
              key={idx}
              className="overflow-x-auto rounded border border-theme-surface-border bg-theme-page-bg p-2.5 font-theme-mono text-xs text-theme-text"
            >
              <code>{block.text}</code>
            </pre>
          );
        }
        return (
          <p key={idx} className="text-xs leading-relaxed text-theme-text-dim">
            <InlineFormattedText text={block.text} />
          </p>
        );
      })}
    </div>
  );
}

interface NormalizedEmailDraft {
  key: string;
  sourceKind: "widget" | "item";
  slug: string;
  title: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  status: WorkboardStatus;
  attachments: Array<{ name: string; summary?: string; content?: string; url?: string }>;
  onePager: string;
  detailsMd: string;
  updatedAt: string;
  rawPayload?: Record<string, unknown>;
}

function normalizeEmailDraftFromWidget(widget: StoredWorkboardWidget): NormalizedEmailDraft {
  const p = asRecord(widget.payload);
  const rawAttachments = Array.isArray(p.attachments) ? p.attachments : [];
  const attachments = rawAttachments
    .map((entry) => {
      if (typeof entry === "string") return { name: entry };
      const r = asRecord(entry);
      const name = asString(r.name) || asString(r.title) || asString(r.filename);
      if (!name) return null;
      return {
        name,
        summary: asString(r.summary) || undefined,
        content: asString(r.content) || asString(r.body) || undefined,
        url: safeExternalUrl(asString(r.url)) ?? undefined,
      };
    })
    .filter((a): a is NonNullable<typeof a> => a !== null);

  const rawStatus = asString(p.status);
  const status: WorkboardStatus =
    rawStatus === "approved" ||
    rawStatus === "sent" ||
    rawStatus === "skipped" ||
    rawStatus === "done" ||
    rawStatus === "waiting" ||
    rawStatus === "in_progress"
      ? rawStatus
      : "open";

  return {
    key: `widget:${widget.slug}`,
    sourceKind: "widget",
    slug: widget.slug,
    title: widget.title,
    from: asString(p.from),
    to: asStringArray(p.to),
    cc: asStringArray(p.cc),
    subject: asString(p.subject) || widget.title,
    body: asString(p.body) || asString(p.text) || widget.description,
    status,
    attachments,
    onePager: asString(p.onePager) || asString(p.one_pager) || asString(p.notes),
    detailsMd: "",
    updatedAt: widget.updatedAt,
    rawPayload: p,
  };
}

function normalizeEmailDraftFromItem(item: StoredWorkboardItem): NormalizedEmailDraft {
  const m = asRecord(item.metadata);
  const rawAttachments = Array.isArray(m.attachments) ? m.attachments : [];
  const attachments = rawAttachments
    .map((entry) => {
      if (typeof entry === "string") return { name: entry };
      const r = asRecord(entry);
      const name = asString(r.name) || asString(r.title) || asString(r.filename);
      if (!name) return null;
      return {
        name,
        summary: asString(r.summary) || undefined,
        content: asString(r.content) || asString(r.body) || undefined,
        url: safeExternalUrl(asString(r.url)) ?? undefined,
      };
    })
    .filter((a): a is NonNullable<typeof a> => a !== null);

  return {
    key: `item:${item.slug}`,
    sourceKind: "item",
    slug: item.slug,
    title: item.title,
    from: asString(m.from),
    to: asStringArray(m.to),
    cc: asStringArray(m.cc),
    subject: asString(m.subject) || item.title,
    body: asString(m.body) || item.summary || item.detailsMd,
    status: item.status,
    attachments,
    onePager: asString(m.onePager) || asString(m.one_pager),
    detailsMd: asString(m.body) ? item.detailsMd : "",
    updatedAt: item.updatedAt,
  };
}

function EmailDraftCard({
  draft,
  isPending,
  onSetStatus,
}: {
  draft: NormalizedEmailDraft;
  isPending: boolean;
  onSetStatus: (status: WorkboardStatus) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [showExtras, setShowExtras] = useState(false);

  const hasExtras =
    draft.attachments.length > 0 || draft.onePager.length > 0 || draft.detailsMd.length > 0;

  const handleCopy = async () => {
    const headerLines = [
      draft.to.length > 0 ? `To: ${draft.to.join(", ")}` : null,
      draft.cc.length > 0 ? `CC: ${draft.cc.join(", ")}` : null,
      `Subject: ${draft.subject}`,
    ].filter(Boolean);
    const fullText = `${headerLines.join("\n")}\n\n${draft.body}`;
    try {
      await navigator.clipboard.writeText(fullText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in non-secure contexts.
    }
  };

  return (
    <article className="rounded-lg border border-theme-surface-border bg-theme-surface p-4 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-theme-heading text-base font-semibold text-theme-text">
              {draft.title}
            </h3>
            <span
              className={`rounded border px-2 py-0.5 text-[11px] font-medium ${STATUS_STYLE[draft.status]}`}
            >
              {draft.status.replace(/_/g, " ")}
            </span>
            <span className="rounded border border-theme-muted-border bg-theme-muted-bg px-1.5 py-0.5 font-theme-mono text-[10px] text-theme-muted-fg">
              {draft.sourceKind === "widget" ? "email-draft widget" : "draft item"}
            </span>
          </div>
          <p className="text-xs text-theme-text-faint">
            Updated {formatTimestamp(draft.updatedAt)} · <span className="font-theme-mono">{draft.slug}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopy}
            className="rounded border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1 text-xs font-medium text-theme-text hover:border-theme-accent"
          >
            {copied ? "Copied!" : "Copy Draft"}
          </button>
          <button
            type="button"
            disabled={isPending || draft.status === "approved"}
            onClick={() => onSetStatus("approved")}
            className="rounded border border-theme-ok-border bg-theme-ok-bg px-2.5 py-1 text-xs font-medium text-theme-ok-fg hover:opacity-90 disabled:opacity-50"
          >
            Approve
          </button>
          <button
            type="button"
            disabled={isPending || draft.status === "sent"}
            onClick={() => onSetStatus("sent")}
            className="rounded bg-theme-accent px-2.5 py-1 text-xs font-semibold text-theme-accent-ink hover:opacity-90 disabled:opacity-50"
          >
            Mark Sent
          </button>
          <button
            type="button"
            disabled={isPending || draft.status === "skipped"}
            onClick={() => onSetStatus("skipped")}
            className="rounded border border-theme-muted-border bg-theme-muted-bg px-2.5 py-1 text-xs font-medium text-theme-muted-fg hover:opacity-90 disabled:opacity-50"
          >
            Skip
          </button>
        </div>
      </div>

      {/* Email Envelope */}
      <dl className="mt-3 grid gap-1.5 rounded border border-theme-surface-border bg-theme-surface-raised/60 p-3 text-xs">
        {draft.from && (
          <div className="grid grid-cols-[4.5rem_1fr] gap-2">
            <dt className="font-semibold text-theme-text-dim">From</dt>
            <dd className="font-theme-mono text-theme-text">{draft.from}</dd>
          </div>
        )}
        {draft.to.length > 0 && (
          <div className="grid grid-cols-[4.5rem_1fr] gap-2">
            <dt className="font-semibold text-theme-text-dim">To</dt>
            <dd className="font-theme-mono text-theme-text">{draft.to.join(", ")}</dd>
          </div>
        )}
        {draft.cc.length > 0 && (
          <div className="grid grid-cols-[4.5rem_1fr] gap-2">
            <dt className="font-semibold text-theme-text-dim">CC</dt>
            <dd className="font-theme-mono text-theme-text">{draft.cc.join(", ")}</dd>
          </div>
        )}
        <div className="grid grid-cols-[4.5rem_1fr] gap-2">
          <dt className="font-semibold text-theme-text-dim">Subject</dt>
          <dd className="font-medium text-theme-text">{draft.subject}</dd>
        </div>
      </dl>

      {/* Formatted Body */}
      <div className="mt-3 whitespace-pre-wrap rounded border border-theme-surface-border bg-theme-page-bg/50 p-3.5 text-sm leading-relaxed text-theme-text">
        {draft.body || <span className="text-theme-text-faint">No body content provided.</span>}
      </div>

      {/* Collapsible Attachments & One-Pagers */}
      {hasExtras && (
        <div className="mt-3 border-t border-theme-surface-border pt-2.5">
          <button
            type="button"
            onClick={() => setShowExtras((v) => !v)}
            className="text-xs font-medium text-theme-accent hover:underline"
          >
            {showExtras ? "Hide" : "Show"} Attachments &amp; One-Pager Context
            {draft.attachments.length > 0 ? ` (${draft.attachments.length})` : ""}
          </button>
          {showExtras && (
            <div className="mt-2.5 space-y-3 rounded border border-theme-surface-border bg-theme-surface-raised/50 p-3">
              {draft.attachments.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
                    Attachments
                  </div>
                  {draft.attachments.map((att, idx) => (
                    <div
                      key={idx}
                      className="rounded border border-theme-surface-border bg-theme-surface p-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-theme-text">{att.name}</span>
                        {att.url && (
                          <a
                            href={att.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-theme-accent underline"
                          >
                            Open link
                          </a>
                        )}
                      </div>
                      {att.summary && <p className="mt-1 text-theme-text-dim">{att.summary}</p>}
                      {att.content && (
                        <div className="mt-2 border-t border-theme-surface-border pt-2">
                          <StructuredDetailsView content={att.content} />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {draft.onePager && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
                    One-Pager / Context
                  </div>
                  <StructuredDetailsView content={draft.onePager} />
                </div>
              )}
              {draft.detailsMd && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
                    Additional Notes
                  </div>
                  <StructuredDetailsView content={draft.detailsMd} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/** Native interactive checklist widget persisted back to SQLite via Server Action. */
function ChecklistWidgetBody({
  widget,
  isPending,
  onPersistPayload,
}: {
  widget: StoredWorkboardWidget;
  isPending: boolean;
  onPersistPayload: (nextPayload: unknown, note: string) => void;
}) {
  const payload = asRecord(widget.payload);
  const rawItems = Array.isArray(payload.items)
    ? payload.items
    : Array.isArray(widget.payload)
      ? widget.payload
      : [];

  const items = rawItems.map((entry, idx) => {
    if (typeof entry === "string") {
      return { id: String(idx), label: entry, checked: false, note: "", tag: "" };
    }
    const r = asRecord(entry);
    return {
      id: asString(r.id) || String(idx),
      label: asString(r.label) || asString(r.title) || asString(r.text) || `Step ${idx + 1}`,
      checked: Boolean(r.checked ?? r.done),
      note: asString(r.note) || asString(r.subtitle),
      tag: asString(r.tag) || asString(r.owner),
    };
  });

  const completedCount = items.filter((i) => i.checked).length;
  const pct = items.length > 0 ? Math.round((completedCount / items.length) * 100) : 0;

  const handleToggle = (idx: number) => {
    const updatedItems = items.map((item, i) =>
      i === idx ? { ...item, checked: !item.checked } : item,
    );
    const toggled = updatedItems[idx];
    if (!toggled) return;
    const nextPayload = Array.isArray(widget.payload)
      ? updatedItems
      : { ...payload, items: updatedItems };
    onPersistPayload(
      nextPayload,
      `${toggled.checked ? "Checked" : "Unchecked"} "${toggled.label}" in ${widget.title}`,
    );
  };

  if (items.length === 0) {
    return <p className="text-xs text-theme-text-faint">Empty checklist widget.</p>;
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 text-xs text-theme-text-dim">
        <span>
          {completedCount} / {items.length} complete
        </span>
        <span className="font-theme-mono">{pct}%</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-theme-surface-raised">
        <div
          className="h-full rounded-full bg-theme-accent transition-all"
          style={{ width: `${pct}%` }}
        />
      </div>
      <ul className="space-y-1.5">
        {items.map((item, idx) => (
          <li
            key={item.id}
            className="flex items-start gap-2.5 rounded border border-theme-surface-border bg-theme-surface-raised/40 px-3 py-2"
          >
            <input
              type="checkbox"
              checked={item.checked}
              disabled={isPending}
              onChange={() => handleToggle(idx)}
              className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`text-sm ${
                    item.checked ? "text-theme-text-faint line-through" : "text-theme-text"
                  }`}
                >
                  {item.label}
                </span>
                {item.tag && (
                  <span className="rounded border border-theme-muted-border bg-theme-muted-bg px-1.5 py-0.5 text-[10px] text-theme-muted-fg">
                    {item.tag}
                  </span>
                )}
              </div>
              {item.note && <p className="mt-0.5 text-xs text-theme-text-dim">{item.note}</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Native calendar strip renderer for schedule / time-block payloads. */
function CalendarStripWidgetBody({ widget }: { widget: StoredWorkboardWidget }) {
  const payload = asRecord(widget.payload);
  const rawEvents = Array.isArray(payload.events)
    ? payload.events
    : Array.isArray(payload.slots)
      ? payload.slots
      : Array.isArray(widget.payload)
        ? widget.payload
        : [];

  if (rawEvents.length === 0) {
    return <p className="text-xs text-theme-text-faint">No calendar blocks in this strip.</p>;
  }

  return (
    <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {rawEvents.map((entry, idx) => {
        const r = asRecord(entry);
        const day = asString(r.day) || asString(r.date) || asString(r.dayLabel);
        const time = asString(r.time) || asString(r.window) || asString(r.startsAt);
        const title = asString(r.title) || asString(r.label) || "Scheduled block";
        const status = asString(r.status);
        const note = asString(r.note) || asString(r.location) || asString(r.attendees);
        return (
          <div
            key={idx}
            className="rounded border border-theme-surface-border bg-theme-surface-raised/50 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-theme-mono text-[11px] font-semibold uppercase tracking-wide text-theme-accent">
                {[day, time].filter(Boolean).join(" · ") || "TBD"}
              </span>
              {status && (
                <span className="rounded border border-theme-info-border bg-theme-info-bg px-1.5 py-0.5 text-[10px] font-medium text-theme-info-fg">
                  {status}
                </span>
              )}
            </div>
            <div className="mt-1 text-sm font-semibold text-theme-text">{title}</div>
            {note && <p className="mt-1 text-xs text-theme-text-dim">{note}</p>}
          </div>
        );
      })}
    </div>
  );
}

/** Native KPI / metric grid renderer. */
function MetricGridWidgetBody({ widget }: { widget: StoredWorkboardWidget }) {
  const payload = asRecord(widget.payload);
  const rawMetrics = Array.isArray(payload.metrics)
    ? payload.metrics
    : Array.isArray(widget.payload)
      ? widget.payload
      : [];

  if (rawMetrics.length === 0) {
    return <p className="text-xs text-theme-text-faint">No metrics published yet.</p>;
  }

  const toneClass = (tone: string) => {
    if (tone === "ok" || tone === "positive") return "text-theme-ok-fg";
    if (tone === "warn" || tone === "warning") return "text-theme-warn-fg";
    if (tone === "err" || tone === "negative" || tone === "danger") return "text-theme-err-fg";
    return "text-theme-accent";
  };

  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {rawMetrics.map((entry, idx) => {
        const r = asRecord(entry);
        const label = asString(r.label) || asString(r.title) || `Metric ${idx + 1}`;
        const value =
          typeof r.value === "number" || typeof r.value === "string" ? String(r.value) : "—";
        const delta = asString(r.delta) || asString(r.sublabel) || asString(r.change);
        const tone = asString(r.tone) || asString(r.status);
        return (
          <div
            key={idx}
            className="rounded border border-theme-surface-border bg-theme-surface-raised/50 p-3"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
              {label}
            </div>
            <div className="mt-1 font-theme-mono text-2xl font-bold text-theme-text">{value}</div>
            {delta && <div className={`mt-1 text-xs font-medium ${toneClass(tone)}`}>{delta}</div>}
          </div>
        );
      })}
    </div>
  );
}

/** Native collapsible document renderer (array of collapsible sections or markdown body). */
function CollapsibleDocWidgetBody({ widget }: { widget: StoredWorkboardWidget }) {
  const payload = asRecord(widget.payload);
  const rawSections = Array.isArray(payload.sections) ? payload.sections : [];
  const fallbackBody = asString(payload.body) || asString(payload.markdown) || asString(payload.content);

  const [openMap, setOpenMap] = useState<Record<number, boolean>>(() => {
    const initial: Record<number, boolean> = {};
    rawSections.forEach((sec, idx) => {
      const r = asRecord(sec);
      initial[idx] = Boolean(r.defaultOpen ?? idx === 0);
    });
    return initial;
  });

  if (rawSections.length === 0) {
    return fallbackBody ? (
      <StructuredDetailsView content={fallbackBody} />
    ) : (
      <p className="text-xs text-theme-text-faint">No document sections provided.</p>
    );
  }

  return (
    <div className="space-y-2">
      {rawSections.map((sec, idx) => {
        const r = asRecord(sec);
        const title = asString(r.title) || asString(r.heading) || `Section ${idx + 1}`;
        const summary = asString(r.summary);
        const body = asString(r.content) || asString(r.body) || asString(r.markdown);
        const isOpen = Boolean(openMap[idx]);
        return (
          <div
            key={idx}
            className="rounded border border-theme-surface-border bg-theme-surface-raised/40"
          >
            <button
              type="button"
              onClick={() => setOpenMap((prev) => ({ ...prev, [idx]: !prev[idx] }))}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left"
            >
              <div>
                <span className="text-sm font-semibold text-theme-text">{title}</span>
                {summary && <span className="ml-2 text-xs text-theme-text-dim">{summary}</span>}
              </div>
              <span className="font-theme-mono text-xs text-theme-accent">
                {isOpen ? "−" : "+"}
              </span>
            </button>
            {isOpen && (
              <div className="border-t border-theme-surface-border px-3 py-2.5">
                <StructuredDetailsView content={body} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Sandboxed Custom HTML/JS Widget Renderer.
 * Strictly uses `sandbox="allow-scripts"` (NO `allow-same-origin`) so custom
 * AI-authored tools cannot read cookies, localStorage, or parent DOM, while
 * receiving GigRadar's active CSS theme variables automatically.
 */
function SandboxedHtmlWidgetBody({
  widget,
  themeVars,
}: {
  widget: StoredWorkboardWidget;
  themeVars: Record<string, string>;
}) {
  const srcDoc = useMemo(
    () => buildSandboxedWidgetSrcDoc(widget.htmlContent ?? "", themeVars),
    [widget.htmlContent, themeVars],
  );

  return (
    <div className="overflow-hidden rounded border border-theme-surface-border bg-theme-surface">
      <iframe
        title={widget.title}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        style={{ height: `${widget.heightPx}px` }}
        className="block w-full border-0 bg-transparent"
        referrerPolicy="no-referrer"
      />
    </div>
  );
}

export function WorkboardClient({
  items,
  widgets,
  events,
  summary,
  initialTab = "queue",
}: {
  items: StoredWorkboardItem[];
  widgets: StoredWorkboardWidget[];
  events: StoredWorkboardEvent[];
  summary: WorkboardSummary;
  initialTab?: WorkboardTab;
}) {
  const [activeTab, setActiveTab] = useState<WorkboardTab>(initialTab);
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; message: string } | null>(null);

  // Action Queue state
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [showCompletedInQueue, setShowCompletedInQueue] = useState<boolean>(false);
  const [expandedItems, setExpandedItems] = useState<Record<number, boolean>>({});

  // Quick Task bar state
  const [quickTitle, setQuickTitle] = useState("");
  const [quickPriority, setQuickPriority] = useState<WorkboardPriority>("normal");
  const [quickCategory, setQuickCategory] = useState<WorkboardCategory>("action");
  const [quickOwner, setQuickOwner] = useState<WorkboardOwner>("mathew");
  const [quickSummary, setQuickSummary] = useState("");
  const [showQuickMore, setShowQuickMore] = useState(false);

  // Custom Canvas state
  const [widgetTypeFilter, setWidgetTypeFilter] = useState<string>("all");
  const [collapsedWidgets, setCollapsedWidgets] = useState<Record<number, boolean>>({});
  const [inspectedWidgets, setInspectedWidgets] = useState<Record<number, boolean>>({});

  const themeVars = useActiveThemeVars();

  // Partition items and drafts
  const queueItems = useMemo(() => {
    return items.filter((item) => {
      if (item.category === "draft") return false;
      if (!showCompletedInQueue && (item.status === "done" || item.status === "sent" || item.status === "skipped")) {
        return false;
      }
      if (categoryFilter !== "all" && item.category !== categoryFilter) return false;
      return true;
    });
  }, [items, categoryFilter, showCompletedInQueue]);

  const normalizedDrafts = useMemo(() => {
    const fromWidgets = widgets
      .filter((w) => w.widgetType === "email-draft" || w.tabGroup === "drafts")
      .filter((w) => w.widgetType === "email-draft")
      .map(normalizeEmailDraftFromWidget);
    const fromItems = items
      .filter((i) => i.category === "draft")
      .map(normalizeEmailDraftFromItem);
    return [...fromWidgets, ...fromItems].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [widgets, items]);

  const filteredWidgets = useMemo(() => {
    return widgets.filter((w) => {
      if (widgetTypeFilter === "all") return true;
      return w.widgetType === widgetTypeFilter;
    });
  }, [widgets, widgetTypeFilter]);

  const shippedItems = useMemo(() => {
    return items
      .filter((i) => i.status === "done" || i.status === "sent" || i.category === "completed")
      .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt));
  }, [items]);

  const notify = (tone: "ok" | "err", message: string) => {
    setFeedback({ tone, message });
  };

  const handleQuickTaskSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickTitle.trim()) return;
    setFeedback(null);
    startTransition(async () => {
      const res = await createQuickTaskAction({
        title: quickTitle,
        summary: quickSummary,
        category: quickCategory,
        priority: quickPriority,
        owner: quickOwner,
      });
      if (res.ok) {
        setQuickTitle("");
        setQuickSummary("");
        setShowQuickMore(false);
        notify("ok", `Added "${res.item?.title ?? "task"}" to Workboard.`);
      } else {
        notify("err", res.error ?? "Failed to create task.");
      }
    });
  };

  const handleItemStatus = (item: StoredWorkboardItem, status: WorkboardStatus, note?: string) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await updateWorkboardItemStatusAction(item.id, status, note);
      if (res.ok) {
        notify("ok", `Marked "${item.title}" as ${status.replace(/_/g, " ")}.`);
      } else {
        notify("err", res.error ?? "Failed to update status.");
      }
    });
  };

  const handleDeleteItem = (item: StoredWorkboardItem) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await deleteWorkboardItemAction(item.id);
      if (res.ok) {
        notify("ok", `Removed "${item.title}".`);
      } else {
        notify("err", res.error ?? "Failed to remove item.");
      }
    });
  };

  const handleDraftWidgetStatus = (draft: NormalizedEmailDraft, status: WorkboardStatus) => {
    setFeedback(null);
    startTransition(async () => {
      if (draft.sourceKind === "item") {
        const res = await updateWorkboardItemStatusAction(
          draft.slug,
          status,
          `Draft "${draft.title}" marked ${status}`,
        );
        if (res.ok) notify("ok", `Draft "${draft.title}" -> ${status}.`);
        else notify("err", res.error ?? "Failed to update draft.");
      } else {
        const nextPayload = { ...(draft.rawPayload ?? {}), status };
        const res = await updateWidgetPayloadAction(
          draft.slug,
          nextPayload,
          `Email draft "${draft.title}" marked ${status}`,
        );
        if (res.ok) notify("ok", `Draft "${draft.title}" -> ${status}.`);
        else notify("err", res.error ?? "Failed to update draft widget.");
      }
    });
  };

  const handleWidgetPayloadUpdate = (slug: string, nextPayload: unknown, note: string) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await updateWidgetPayloadAction(slug, nextPayload, note);
      if (!res.ok) notify("err", res.error ?? "Failed to save widget state.");
    });
  };

  const handleTogglePin = (widget: StoredWorkboardWidget) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await toggleWidgetPinnedAction(widget.slug, !widget.pinned);
      if (res.ok) {
        notify("ok", widget.pinned ? `Unpinned "${widget.title}".` : `Pinned "${widget.title}".`);
      } else {
        notify("err", res.error ?? "Failed to update pin state.");
      }
    });
  };

  const handleDeleteWidget = (widget: StoredWorkboardWidget) => {
    setFeedback(null);
    startTransition(async () => {
      const res = await deleteWorkboardWidgetAction(widget.id);
      if (res.ok) {
        notify("ok", `Deleted widget "${widget.title}".`);
      } else {
        notify("err", res.error ?? "Failed to delete widget.");
      }
    });
  };

  return (
    <main className="mx-auto max-w-[88rem] space-y-6 px-4 py-6">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-theme-heading text-2xl font-semibold tracking-tight text-theme-text">
            AI Workboard &amp; Custom Canvas
          </h1>
          <p className="text-sm text-theme-text-dim">
            Live task queues, approval drafts, shipped audit logs, and sandboxed AI-authored mini-tools.
          </p>
        </div>
        {feedback && (
          <div
            role="status"
            className={`rounded border px-3 py-1.5 text-xs font-medium ${
              feedback.tone === "ok"
                ? "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg"
                : "border-theme-err-border bg-theme-err-bg text-theme-err-fg"
            }`}
          >
            {feedback.message}
          </div>
        )}
      </div>

      {/* KPI Strip */}
      <section aria-label="Workboard summary" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => setActiveTab("queue")}
          className={`rounded-lg border p-4 text-left transition-colors ${
            activeTab === "queue"
              ? "border-theme-accent bg-theme-surface-raised"
              : "border-theme-surface-border bg-theme-surface hover:border-theme-surface-border-strong"
          }`}
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
            Open Actions
          </div>
          <div className="mt-1 font-theme-mono text-2xl font-bold text-theme-text">
            {summary.openActions}
          </div>
          <div className="mt-0.5 text-xs text-theme-text-faint">Queued for Mathew or agents</div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("drafts")}
          className={`rounded-lg border p-4 text-left transition-colors ${
            activeTab === "drafts"
              ? "border-theme-accent bg-theme-surface-raised"
              : "border-theme-surface-border bg-theme-surface hover:border-theme-surface-border-strong"
          }`}
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
            Holding Drafts
          </div>
          <div className="mt-1 font-theme-mono text-2xl font-bold text-theme-text">
            {summary.holdingDrafts}
          </div>
          <div className="mt-0.5 text-xs text-theme-text-faint">Waiting for copy, approve, or send</div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("custom")}
          className={`rounded-lg border p-4 text-left transition-colors ${
            activeTab === "custom"
              ? "border-theme-accent bg-theme-surface-raised"
              : "border-theme-surface-border bg-theme-surface hover:border-theme-surface-border-strong"
          }`}
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
            Custom AI Widgets
          </div>
          <div className="mt-1 font-theme-mono text-2xl font-bold text-theme-text">
            {summary.customWidgets}
          </div>
          <div className="mt-0.5 text-xs text-theme-text-faint">
            {summary.customHtmlWidgets} sandboxed HTML/JS mini-tools
          </div>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("shipped")}
          className={`rounded-lg border p-4 text-left transition-colors ${
            activeTab === "shipped"
              ? "border-theme-accent bg-theme-surface-raised"
              : "border-theme-surface-border bg-theme-surface hover:border-theme-surface-border-strong"
          }`}
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
            Completed Today
          </div>
          <div className="mt-1 font-theme-mono text-2xl font-bold text-theme-text">
            {summary.completedToday}
          </div>
          <div className="mt-0.5 text-xs text-theme-text-faint">
            {summary.totalCompleted} total shipped · {events.length} events
          </div>
        </button>
      </section>

      {/* Primary 4 Tabs */}
      <div
        role="tablist"
        aria-label="Workboard views"
        className="flex flex-wrap items-center gap-1.5 border-b border-theme-surface-border pb-2"
      >
        {(
          [
            { id: "queue", label: "Action Queue", count: summary.openActions },
            { id: "drafts", label: "Approval Drafts", count: normalizedDrafts.length },
            { id: "custom", label: "AI Custom Canvas", count: widgets.length },
            { id: "shipped", label: "Shipped Log", count: shippedItems.length },
          ] as const
        ).map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              role="tab"
              type="button"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                active
                  ? "bg-theme-accent text-theme-accent-ink"
                  : "border border-theme-surface-border bg-theme-surface text-theme-text-dim hover:border-theme-surface-border-strong hover:text-theme-text"
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 font-theme-mono text-[11px] ${
                  active
                    ? "bg-black/15 text-theme-accent-ink"
                    : "bg-theme-surface-raised text-theme-text-dim"
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* TAB 1: ACTION QUEUE */}
      {activeTab === "queue" && (
        <section className="space-y-4">
          {/* Inline + Quick Task Bar */}
          <form
            onSubmit={handleQuickTaskSubmit}
            className="rounded-lg border border-theme-surface-border bg-theme-surface p-3.5"
          >
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={quickTitle}
                onChange={(e) => setQuickTitle(e.target.value)}
                placeholder="+ Quick Task — add an action item directly to SQLite..."
                aria-label="Quick task title"
                className="min-w-[16rem] flex-1 rounded border border-theme-surface-border bg-theme-surface-raised px-3 py-1.5 text-sm text-theme-text placeholder:text-theme-text-faint focus:border-theme-accent focus:outline-none"
              />
              <select
                aria-label="Task priority"
                value={quickPriority}
                onChange={(e) => setQuickPriority(e.target.value as WorkboardPriority)}
                className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1.5 text-xs text-theme-text"
              >
                <option value="urgent">Urgent</option>
                <option value="high">High</option>
                <option value="normal">Normal</option>
                <option value="low">Low</option>
              </select>
              <select
                aria-label="Task category"
                value={quickCategory}
                onChange={(e) => setQuickCategory(e.target.value as WorkboardCategory)}
                className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1.5 text-xs text-theme-text"
              >
                <option value="action">Action</option>
                <option value="follow_up">Follow-up</option>
                <option value="grant">Grant</option>
                <option value="infra">Infra</option>
                <option value="draft">Draft</option>
              </select>
              <select
                aria-label="Task owner"
                value={quickOwner}
                onChange={(e) => setQuickOwner(e.target.value as WorkboardOwner)}
                className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1.5 text-xs text-theme-text"
              >
                <option value="mathew">Mathew</option>
                <option value="assistant">Assistant</option>
                <option value="agent">AI Agent</option>
              </select>
              <button
                type="button"
                onClick={() => setShowQuickMore((v) => !v)}
                className="rounded border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1.5 text-xs text-theme-text-dim hover:text-theme-text"
              >
                {showQuickMore ? "Less" : "Notes"}
              </button>
              <button
                type="submit"
                disabled={isPending || !quickTitle.trim()}
                className="rounded bg-theme-accent px-3.5 py-1.5 text-xs font-semibold text-theme-accent-ink hover:opacity-90 disabled:opacity-50"
              >
                + Add Task
              </button>
            </div>
            {showQuickMore && (
              <div className="mt-2.5">
                <input
                  type="text"
                  value={quickSummary}
                  onChange={(e) => setQuickSummary(e.target.value)}
                  placeholder="Optional one-line summary or context..."
                  className="w-full rounded border border-theme-surface-border bg-theme-surface-raised px-3 py-1.5 text-xs text-theme-text placeholder:text-theme-text-faint focus:border-theme-accent focus:outline-none"
                />
              </div>
            )}
          </form>

          {/* Filters */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {(["all", "action", "follow_up", "grant", "infra"] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                    categoryFilter === cat
                      ? "border-theme-accent bg-theme-accent-dim text-theme-accent"
                      : "border-theme-surface-border bg-theme-surface text-theme-text-dim hover:text-theme-text"
                  }`}
                >
                  {cat === "all" ? "All categories" : CATEGORY_LABEL[cat]}
                </button>
              ))}
            </div>
            <label className="inline-flex items-center gap-1.5 text-xs text-theme-text-dim">
              <input
                type="checkbox"
                checked={showCompletedInQueue}
                onChange={(e) => setShowCompletedInQueue(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              <span>Show done / skipped</span>
            </label>
          </div>

          {/* Task Cards */}
          {queueItems.length === 0 ? (
            <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-6 text-sm text-theme-text-dim">
              Queue is clear. Add a quick task above or have an AI agent publish tasks via MCP{" "}
              <code className="font-theme-mono text-theme-text">upsert_workboard_item</code>.
            </div>
          ) : (
            <div className="space-y-2.5">
              {queueItems.map((item) => {
                const checked = item.status === "done" || item.status === "sent";
                const isExpanded = Boolean(expandedItems[item.id]);
                const externalHref = safeExternalUrl(item.sourceUrl);
                return (
                  <article
                    key={item.id}
                    className="rounded-lg border border-theme-surface-border bg-theme-surface p-3.5 transition-colors hover:border-theme-surface-border-strong"
                  >
                    <div className="flex flex-wrap items-start gap-3">
                      <input
                        type="checkbox"
                        aria-label={`Mark ${item.title} as done`}
                        checked={checked}
                        disabled={isPending}
                        onChange={() => handleItemStatus(item, checked ? "open" : "done")}
                        className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]"
                      />

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3
                            className={`text-sm font-semibold ${
                              checked
                                ? "text-theme-text-faint line-through"
                                : "text-theme-text"
                            }`}
                          >
                            {item.title}
                          </h3>
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${PRIORITY_STYLE[item.priority]}`}
                          >
                            {item.priority}
                          </span>
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLE[item.status]}`}
                          >
                            {item.status.replace(/_/g, " ")}
                          </span>
                          <span className="rounded border border-theme-muted-border bg-theme-muted-bg px-1.5 py-0.5 text-[10px] text-theme-muted-fg">
                            {CATEGORY_LABEL[item.category]}
                          </span>
                          <span className="rounded border border-theme-surface-border bg-theme-surface-raised px-1.5 py-0.5 text-[10px] text-theme-text-dim">
                            {OWNER_LABEL[item.owner]}
                          </span>
                        </div>

                        {item.summary && (
                          <p className="text-xs leading-relaxed text-theme-text-dim">
                            {item.summary}
                          </p>
                        )}

                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-theme-text-faint">
                          <span className="font-theme-mono">{item.slug}</span>
                          <span>Updated {formatTimestamp(item.updatedAt)}</span>
                          {externalHref && (
                            <a
                              href={externalHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-theme-accent hover:underline"
                            >
                              {item.sourceLabel || "Source link"} ↗
                            </a>
                          )}
                          {!externalHref && item.sourceLabel && <span>{item.sourceLabel}</span>}
                        </div>
                      </div>

                      {/* Action Controls */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        {item.detailsMd && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedItems((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                            }
                            className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1 text-xs font-medium text-theme-accent hover:border-theme-accent"
                          >
                            {isExpanded ? "Hide Details" : "Details"}
                          </button>
                        )}
                        {!checked && (
                          <>
                            <button
                              type="button"
                              disabled={isPending || item.status === "approved"}
                              onClick={() => handleItemStatus(item, "approved")}
                              className="rounded border border-theme-ok-border bg-theme-ok-bg px-2 py-1 text-xs font-medium text-theme-ok-fg hover:opacity-90 disabled:opacity-50"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              disabled={isPending}
                              onClick={() => handleItemStatus(item, "done")}
                              className="rounded bg-theme-accent px-2 py-1 text-xs font-semibold text-theme-accent-ink hover:opacity-90 disabled:opacity-50"
                            >
                              Done
                            </button>
                            <button
                              type="button"
                              disabled={isPending || item.status === "skipped"}
                              onClick={() => handleItemStatus(item, "skipped")}
                              className="rounded border border-theme-muted-border bg-theme-muted-bg px-2 py-1 text-xs font-medium text-theme-muted-fg hover:opacity-90 disabled:opacity-50"
                            >
                              Skip
                            </button>
                          </>
                        )}
                        {checked && (
                          <button
                            type="button"
                            disabled={isPending}
                            onClick={() => handleItemStatus(item, "open")}
                            className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1 text-xs text-theme-text-dim hover:text-theme-text"
                          >
                            Reopen
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isPending}
                          onClick={() => handleDeleteItem(item)}
                          title="Delete item"
                          className="rounded border border-transparent px-1.5 py-1 text-xs text-theme-text-faint hover:border-theme-err-border hover:text-theme-err-fg"
                        >
                          ×
                        </button>
                      </div>
                    </div>

                    {/* Collapsible Details Drawer */}
                    {item.detailsMd && isExpanded && (
                      <div className="mt-3 rounded border border-theme-surface-border bg-theme-surface-raised/40 p-3.5">
                        <StructuredDetailsView content={item.detailsMd} />
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* TAB 2: APPROVAL DRAFTS */}
      {activeTab === "drafts" && (
        <section className="space-y-4">
          {normalizedDrafts.length === 0 ? (
            <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-6 text-sm text-theme-text-dim">
              No approval drafts waiting. Agents can publish structured drafts via{" "}
              <code className="font-theme-mono text-theme-text">publish_workboard_widget</code>{" "}
              (<code className="font-theme-mono text-theme-text">widgetType: &quot;email-draft&quot;</code>) or{" "}
              <code className="font-theme-mono text-theme-text">upsert_workboard_item</code>{" "}
              (<code className="font-theme-mono text-theme-text">category: &quot;draft&quot;</code>).
            </div>
          ) : (
            <div className="space-y-4">
              {normalizedDrafts.map((draft) => (
                <EmailDraftCard
                  key={draft.key}
                  draft={draft}
                  isPending={isPending}
                  onSetStatus={(status) => handleDraftWidgetStatus(draft, status)}
                />
              ))}
            </div>
          )}
        </section>
      )}

      {/* TAB 3: AI CUSTOM CANVAS */}
      {activeTab === "custom" && (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  "all",
                  "custom-html",
                  "checklist",
                  "metric-grid",
                  "calendar-strip",
                  "collapsible-doc",
                  "email-draft",
                ] as const
              ).map((type) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => setWidgetTypeFilter(type)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                    widgetTypeFilter === type
                      ? "border-theme-accent bg-theme-accent-dim text-theme-accent"
                      : "border-theme-surface-border bg-theme-surface text-theme-text-dim hover:text-theme-text"
                  }`}
                >
                  {type === "all" ? "All widgets" : WIDGET_TYPE_LABEL[type]}
                </button>
              ))}
            </div>
            <span className="text-xs text-theme-text-faint">
              Custom HTML/JS widgets run strictly inside <code className="font-theme-mono">sandbox=&quot;allow-scripts&quot;</code>
            </span>
          </div>

          {filteredWidgets.length === 0 ? (
            <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-6 text-sm text-theme-text-dim">
              No widgets on the canvas yet. Publish interactive structured widgets or custom HTML/JS
              mini-tools via MCP{" "}
              <code className="font-theme-mono text-theme-text">publish_workboard_widget</code>.
            </div>
          ) : (
            <div className="space-y-4">
              {filteredWidgets.map((widget) => {
                const isCollapsed = Boolean(collapsedWidgets[widget.id]);
                const isInspected = Boolean(inspectedWidgets[widget.id]);
                return (
                  <article
                    key={widget.id}
                    className={`rounded-lg border bg-theme-surface p-4 ${
                      widget.pinned
                        ? "border-theme-accent"
                        : "border-theme-surface-border"
                    }`}
                  >
                    <header className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-theme-heading text-base font-semibold text-theme-text">
                            {widget.title}
                          </h3>
                          {widget.pinned && (
                            <span className="rounded border border-theme-accent bg-theme-accent-dim px-1.5 py-0.5 text-[10px] font-semibold uppercase text-theme-accent">
                              Pinned
                            </span>
                          )}
                          <span className="rounded border border-theme-info-border bg-theme-info-bg px-1.5 py-0.5 text-[10px] font-medium text-theme-info-fg">
                            {WIDGET_TYPE_LABEL[widget.widgetType]}
                          </span>
                          <span className="rounded border border-theme-muted-border bg-theme-muted-bg px-1.5 py-0.5 font-theme-mono text-[10px] text-theme-muted-fg">
                            {widget.tabGroup}
                          </span>
                        </div>
                        {widget.description && (
                          <p className="text-xs text-theme-text-dim">{widget.description}</p>
                        )}
                        <p className="text-[11px] text-theme-text-faint">
                          by <span className="font-medium text-theme-text-dim">{widget.createdBy}</span>{" "}
                          · updated {formatTimestamp(widget.updatedAt)} ·{" "}
                          <span className="font-theme-mono">{widget.slug}</span>
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isPending}
                          onClick={() => handleTogglePin(widget)}
                          className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1 text-xs text-theme-text-dim hover:border-theme-accent hover:text-theme-text"
                        >
                          {widget.pinned ? "Unpin" : "Pin"}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setInspectedWidgets((prev) => ({
                              ...prev,
                              [widget.id]: !prev[widget.id],
                            }))
                          }
                          className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1 text-xs text-theme-text-dim hover:border-theme-accent hover:text-theme-text"
                        >
                          {isInspected ? "Hide Source" : "Inspect"}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedWidgets((prev) => ({
                              ...prev,
                              [widget.id]: !prev[widget.id],
                            }))
                          }
                          className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1 text-xs text-theme-text-dim hover:border-theme-accent hover:text-theme-text"
                        >
                          {isCollapsed ? "Expand" : "Collapse"}
                        </button>
                        <button
                          type="button"
                          disabled={isPending}
                          onClick={() => handleDeleteWidget(widget)}
                          className="rounded border border-theme-err-border bg-theme-err-bg px-2 py-1 text-xs font-medium text-theme-err-fg hover:opacity-90 disabled:opacity-50"
                        >
                          Delete
                        </button>
                      </div>
                    </header>

                    {/* Widget Body */}
                    {!isCollapsed && (
                      <div className="mt-3.5">
                        {widget.widgetType === "checklist" && (
                          <ChecklistWidgetBody
                            widget={widget}
                            isPending={isPending}
                            onPersistPayload={(nextPayload, note) =>
                              handleWidgetPayloadUpdate(widget.slug, nextPayload, note)
                            }
                          />
                        )}
                        {widget.widgetType === "calendar-strip" && (
                          <CalendarStripWidgetBody widget={widget} />
                        )}
                        {widget.widgetType === "metric-grid" && (
                          <MetricGridWidgetBody widget={widget} />
                        )}
                        {widget.widgetType === "collapsible-doc" && (
                          <CollapsibleDocWidgetBody widget={widget} />
                        )}
                        {widget.widgetType === "email-draft" && (
                          <EmailDraftCard
                            draft={normalizeEmailDraftFromWidget(widget)}
                            isPending={isPending}
                            onSetStatus={(status) =>
                              handleDraftWidgetStatus(normalizeEmailDraftFromWidget(widget), status)
                            }
                          />
                        )}
                        {widget.widgetType === "custom-html" && (
                          <SandboxedHtmlWidgetBody widget={widget} themeVars={themeVars} />
                        )}
                      </div>
                    )}

                    {/* Optional Source / Payload Inspector */}
                    {isInspected && (
                      <div className="mt-3 rounded border border-theme-surface-border bg-theme-page-bg p-3">
                        <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-theme-text-dim">
                          <span>
                            {widget.widgetType === "custom-html"
                              ? "Raw HTML/JS Source (Read-Only)"
                              : "Structured JSON Payload"}
                          </span>
                          <span className="font-theme-mono">
                            {widget.widgetType === "custom-html"
                              ? `${widget.htmlContent?.length ?? 0} chars · ${widget.heightPx}px`
                              : `sort=${widget.sortOrder}`}
                          </span>
                        </div>
                        <pre className="max-h-72 overflow-auto font-theme-mono text-xs text-theme-text">
                          <code>
                            {widget.widgetType === "custom-html"
                              ? widget.htmlContent ?? ""
                              : JSON.stringify(widget.payload, null, 2)}
                          </code>
                        </pre>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* TAB 4: SHIPPED LOG */}
      {activeTab === "shipped" && (
        <section className="grid gap-6 lg:grid-cols-12">
          {/* Completed Items */}
          <div className="space-y-3 lg:col-span-6">
            <h2 className="font-theme-heading text-base font-semibold text-theme-text">
              Completed &amp; Shipped ({shippedItems.length})
            </h2>
            {shippedItems.length === 0 ? (
              <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-5 text-xs text-theme-text-dim">
                Nothing marked done or sent yet.
              </div>
            ) : (
              <div className="space-y-2.5">
                {shippedItems.map((item) => {
                  const isExpanded = Boolean(expandedItems[item.id]);
                  return (
                    <article
                      key={item.id}
                      className="rounded-lg border border-theme-surface-border bg-theme-surface p-3.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-semibold text-theme-text">{item.title}</h3>
                            <span
                              className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${STATUS_STYLE[item.status]}`}
                            >
                              {item.status}
                            </span>
                            <span className="rounded border border-theme-muted-border bg-theme-muted-bg px-1.5 py-0.5 text-[10px] text-theme-muted-fg">
                              {OWNER_LABEL[item.owner]}
                            </span>
                          </div>
                          {item.summary && (
                            <p className="text-xs text-theme-text-dim">{item.summary}</p>
                          )}
                          <p className="text-[11px] text-theme-text-faint">
                            Completed {formatTimestamp(item.completedAt ?? item.updatedAt)} ·{" "}
                            <span className="font-theme-mono">{item.slug}</span>
                          </p>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {item.detailsMd && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedItems((prev) => ({
                                  ...prev,
                                  [item.id]: !prev[item.id],
                                }))
                              }
                              className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1 text-xs text-theme-accent"
                            >
                              {isExpanded ? "Hide" : "Details"}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isPending}
                            onClick={() => handleItemStatus(item, "open")}
                            className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-1 text-xs text-theme-text-dim hover:text-theme-text"
                          >
                            Reopen
                          </button>
                        </div>
                      </div>
                      {item.detailsMd && isExpanded && (
                        <div className="mt-3 rounded border border-theme-surface-border bg-theme-surface-raised/40 p-3">
                          <StructuredDetailsView content={item.detailsMd} />
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>

          {/* Live Audit Timeline */}
          <div className="space-y-3 lg:col-span-6">
            <h2 className="font-theme-heading text-base font-semibold text-theme-text">
              Live Activity Feed ({events.length})
            </h2>
            {events.length === 0 ? (
              <div className="rounded-lg border border-theme-surface-border bg-theme-surface p-5 text-xs text-theme-text-dim">
                No audit events recorded yet.
              </div>
            ) : (
              <ol className="space-y-2 rounded-lg border border-theme-surface-border bg-theme-surface p-4">
                {events.map((ev) => (
                  <li
                    key={ev.id}
                    className="flex items-start gap-3 border-b border-theme-surface-border/70 pb-2.5 last:border-b-0 last:pb-0"
                  >
                    <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-theme-accent" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="rounded border border-theme-surface-border bg-theme-surface-raised px-1.5 py-0.5 font-medium text-theme-text">
                          {ev.actor}
                        </span>
                        <span className="rounded border border-theme-info-border bg-theme-info-bg px-1.5 py-0.5 font-theme-mono text-[10px] text-theme-info-fg">
                          {ev.action}
                        </span>
                        {(ev.itemTitle || ev.widgetTitle) && (
                          <span className="truncate font-medium text-theme-text">
                            {ev.itemTitle ?? ev.widgetTitle}
                          </span>
                        )}
                        <span className="ml-auto font-theme-mono text-[11px] text-theme-text-faint">
                          {formatTimestamp(ev.createdAt)}
                        </span>
                      </div>
                      {ev.note && <p className="text-xs text-theme-text-dim">{ev.note}</p>}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </section>
      )}
    </main>
  );
}
