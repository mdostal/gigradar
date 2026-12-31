"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { PluginId } from "@/lib/plugins/registry";

export interface NowStripPlaceholder {
  id: string;
  contactName: string;
  organization: string | null;
  windowLabel: string;
  status: string;
  signalKind: string;
  gigKey: string | null;
  prepContext: string | null;
}

export interface NowStripData {
  openIssuesCount: number;
  retainerAlertCount: number;
  appliedToday: number;
  dailyCap: number;
  submitMode: string;
  nextCallLabel: string | null;
  activePluginCount: number;
  placeholders?: NowStripPlaceholder[];
  /** Proposed holds that are over or came from an automated sender; not in `placeholders`. */
  staleHoldCount?: number;
}

function formatLocalClock(now: Date): string {
  try {
    const time = new Intl.DateTimeFormat(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(now);
    const tzPart = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
      .formatToParts(now)
      .find((p) => p.type === "timeZoneName")?.value;
    return tzPart ? `${time} ${tzPart}` : time;
  } catch {
    return now.toTimeString().slice(0, 5);
  }
}

export function NowStrip({
  data,
  dockOpen,
  onToggleDock,
}: {
  data: NowStripData;
  dockOpen: boolean;
  onToggleDock: (tab?: PluginId) => void;
}) {
  const [clock, setClock] = useState<string>("--:--");
  const [placeholders, setPlaceholders] = useState<NowStripPlaceholder[]>(data.placeholders ?? []);
  const [holdsExpanded, setHoldsExpanded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [staleHoldCount, setStaleHoldCount] = useState(data.staleHoldCount ?? 0);
  const [dismissing, setDismissing] = useState<"idle" | "busy" | "failed">("idle");

  useEffect(() => {
    setPlaceholders(data.placeholders ?? []);
  }, [data.placeholders]);

  useEffect(() => {
    setStaleHoldCount(data.staleHoldCount ?? 0);
  }, [data.staleHoldCount]);

  const dismissStaleHolds = async () => {
    setDismissing("busy");
    try {
      const resp = await fetch("/api/calendar-placeholders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "dismiss_stale" }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      setStaleHoldCount(0);
      setDismissing("idle");
    } catch {
      setDismissing("failed");
    }
  };

  const handlePlaceholderAction = async (id: string, action: "confirm" | "clear" | "hand_to_cardea") => {
    setBusyId(id);
    try {
      const resp = await fetch(`/api/calendar-placeholders/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!resp.ok) return;
      if (action === "clear") {
        setPlaceholders((prev) => prev.filter((p) => p.id !== id));
      } else {
        const nextStatus = action === "confirm" ? "confirmed" : "handed_to_cardea";
        setPlaceholders((prev) => prev.map((p) => (p.id === id ? { ...p, status: nextStatus } : p)));
      }
    } finally {
      setBusyId(null);
    }
  };

  useEffect(() => {
    const tick = () => setClock(formatLocalClock(new Date()));
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, []);

  return (
    <div
      role="region"
      aria-label="Now and Today command strip"
      className="border-b border-theme-surface-border bg-theme-surface text-theme-text"
    >
      <div className="mx-auto flex min-h-[40px] max-w-6xl items-center justify-between gap-2 px-4 py-1.5 text-xs">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto [scrollbar-width:none] max-sm:pr-6 max-sm:[mask-image:linear-gradient(to_right,#000_calc(100%-1.5rem),transparent)] sm:flex-wrap [&>*]:shrink-0">
          <span
            className="hidden items-center rounded border border-theme-surface-border bg-theme-surface-raised min-h-7 px-2 py-0.5 font-theme-mono font-medium text-theme-text sm:inline-flex"
            aria-label="Current local time"
          >
            {clock}
          </span>

          {data.nextCallLabel ? (
            <button
              type="button"
              onClick={() => onToggleDock("cardea")}
              className="inline-flex items-center gap-1.5 rounded border border-theme-info-border bg-theme-info-bg min-h-7 px-2 py-0.5 font-medium text-theme-info-fg hover:opacity-90"
            >
              <span>Next call: {data.nextCallLabel}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onToggleDock("cardea")}
              className="inline-flex items-center gap-1 rounded border border-theme-surface-border bg-theme-surface-raised min-h-7 px-2 py-0.5 text-theme-text-dim hover:text-theme-text"
            >
              Cardea Dossier
            </button>
          )}

          <Link
            href="/engagements?filter=alerts"
            className={[
              "inline-flex items-center gap-1 rounded border min-h-7 px-2 py-0.5 font-medium",
              data.retainerAlertCount > 0
                ? "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg"
                : "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg",
            ].join(" ")}
          >
            {data.retainerAlertCount > 0
              ? `${data.retainerAlertCount} retainer/invoice alert${data.retainerAlertCount === 1 ? "" : "s"}`
              : "Retainers clear"}
          </Link>

          <Link
            href="/apply"
            className="max-sm:order-first inline-flex items-center gap-1 rounded border border-theme-surface-border bg-theme-surface-raised min-h-7 px-2 py-0.5 text-theme-text"
            title={`Apply queue: ${data.appliedToday} of ${data.dailyCap} sent today, submit policy ${data.submitMode}`}
          >
            <span className="sr-only">Apply queue:</span>
            <span className="font-theme-mono font-medium">
              {data.appliedToday}/{data.dailyCap}
            </span>
            <span className="text-theme-text-dim">today · {data.submitMode}</span>
          </Link>

          {placeholders.length > 0 && (
            <button
              type="button"
              onClick={() => setHoldsExpanded((prev) => !prev)}
              aria-expanded={holdsExpanded}
              className="inline-flex items-center gap-1.5 rounded border border-theme-warn-border bg-theme-warn-bg min-h-7 px-2 py-0.5 font-medium text-theme-warn-fg hover:opacity-90"
            >
              <span>
                {placeholders.length} hold{placeholders.length === 1 ? "" : "s"}: {placeholders[0]!.contactName} (
                {placeholders[0]!.windowLabel})
              </span>
            </button>
          )}

          {staleHoldCount > 0 && (
            <button
              type="button"
              disabled={dismissing === "busy"}
              onClick={dismissStaleHolds}
              title="Proposed holds whose time has passed, or that came from a newsletter or no-reply sender"
              className="inline-flex items-center gap-1 rounded border border-theme-surface-border bg-theme-surface-raised min-h-7 px-2 py-0.5 text-theme-text-dim hover:text-theme-text disabled:opacity-50"
            >
              {dismissing === "failed"
                ? "Could not dismiss holds. Try again"
                : `Dismiss ${staleHoldCount} stale/newsletter hold${staleHoldCount === 1 ? "" : "s"}`}
            </button>
          )}

          {data.openIssuesCount > 0 && (
            <Link
              href="/#needs-you"
              className="inline-flex items-center gap-1 rounded border border-theme-err-border bg-theme-err-bg min-h-7 px-2 py-0.5 font-medium text-theme-err-fg max-sm:order-first"
            >
              {data.openIssuesCount} needs you
            </Link>
          )}
        </div>

        <button
          type="button"
          onClick={() => onToggleDock()}
          aria-expanded={dockOpen}
          aria-controls="gigradar-assistants-dock"
          className="inline-flex shrink-0 items-center gap-1.5 rounded border border-theme-surface-border-strong bg-theme-surface-raised min-h-7 px-2.5 py-0.5 font-medium text-theme-text hover:border-theme-accent"
        >
          <span
            className="inline-block h-2 w-2 rounded-full bg-theme-status-connected"
            aria-hidden="true"
          />
          <span>Assistants ({data.activePluginCount})</span>
        </button>
      </div>
      {holdsExpanded && placeholders.length > 0 && (
        <div
          role="region"
          aria-label="Unscheduled call placeholders"
          className="border-t border-theme-surface-border bg-theme-surface-raised px-4 py-2 text-xs"
        >
          <div className="mx-auto flex max-w-6xl flex-col gap-1.5">
            {placeholders.map((ph) => (
              <div
                key={ph.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-theme-surface-border bg-theme-surface px-2.5 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-theme-text">
                    [GigRadar Hold] {ph.contactName}
                    {ph.organization ? ` (${ph.organization})` : ""}
                  </span>
                  <span className="text-theme-text-dim">{ph.windowLabel}</span>
                  <span className="rounded bg-theme-surface-raised px-1.5 py-0.5 font-theme-mono text-[10px] uppercase text-theme-text-dim">
                    {ph.status}
                  </span>
                  {ph.prepContext && <span className="text-theme-text-dim">— {ph.prepContext}</span>}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busyId === ph.id || ph.status === "confirmed"}
                    onClick={() => handlePlaceholderAction(ph.id, "confirm")}
                    className="rounded border border-theme-ok-border bg-theme-ok-bg min-h-7 px-2 py-0.5 font-medium text-theme-ok-fg disabled:opacity-50"
                  >
                    Confirm
                  </button>
                  <button
                    type="button"
                    disabled={busyId === ph.id}
                    onClick={() => handlePlaceholderAction(ph.id, "clear")}
                    className="rounded border border-theme-surface-border bg-theme-surface-raised min-h-7 px-2 py-0.5 font-medium text-theme-text hover:border-theme-err-border disabled:opacity-50"
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    disabled={busyId === ph.id || ph.status === "handed_to_cardea"}
                    onClick={() => handlePlaceholderAction(ph.id, "hand_to_cardea")}
                    className="rounded border border-theme-info-border bg-theme-info-bg min-h-7 px-2 py-0.5 font-medium text-theme-info-fg disabled:opacity-50"
                  >
                    Hand to Cardea
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
