"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LIVING_LIST_SECTION_ORDER,
  type LivingListSection,
  type LivingListSnapshot,
} from "@/lib/living-list/types";
import { LivingListRow } from "./living-list-row";
import { useLivingListFlip } from "./use-living-list-motion";

export type LivingListVariant = "today" | "panel" | "widget";

const SECTION_META: Record<
  LivingListSection,
  { title: string; emptyText: string; badgeTone: string }
> = {
  needs_you: {
    title: "Needs you",
    emptyText: "Nothing waiting on you right now.",
    badgeTone: "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg",
  },
  booked_calls: {
    title: "Booked calls",
    emptyText: "No upcoming calls on file.",
    badgeTone: "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg",
  },
  replies: {
    title: "Replies since last look",
    emptyText: "No new replies since you last checked.",
    badgeTone: "border-theme-surface-border bg-theme-surface-raised text-theme-text",
  },
  outcomes: {
    title: "Outcomes recorded",
    emptyText: "No recent outcomes recorded.",
    badgeTone: "border-theme-surface-border bg-theme-surface-raised text-theme-text-dim",
  },
  ignored: {
    title: "Ignored and why",
    emptyText: "Nothing ignored.",
    badgeTone: "border-theme-surface-border bg-theme-surface-raised text-theme-text-dim",
  },
};

export interface LivingListProps {
  initialSnapshot: LivingListSnapshot;
  variant?: LivingListVariant;
  /** Optional polling interval in ms (0 disables auto-polling). */
  pollIntervalMs?: number;
  /** Optional external snapshot override (useful for tests or host-driven updates). */
  incomingSnapshot?: LivingListSnapshot | null;
}

export function LivingList({
  initialSnapshot,
  variant = "today",
  pollIntervalMs = 30_000,
  incomingSnapshot = null,
}: LivingListProps) {
  const [snapshot, setSnapshot] = useState<LivingListSnapshot>(initialSnapshot);
  const [pendingSnapshot, setPendingSnapshot] = useState<LivingListSnapshot | null>(null);
  const [exitingIds, setExitingIds] = useState<Set<string>>(new Set());
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const isBusyRef = useRef(false);
  const isFrozen = pointerInside || focusInside || menuOpen;
  isBusyRef.current = isFrozen;

  const commitOrQueue = useCallback((next: LivingListSnapshot, force = false) => {
    if (!force && isBusyRef.current) {
      setPendingSnapshot(next);
    } else {
      setSnapshot(next);
      setPendingSnapshot(null);
    }
  }, []);

  // Accept externally pushed snapshots while honoring pointer/focus freeze.
  useEffect(() => {
    if (incomingSnapshot && incomingSnapshot.generatedAt !== snapshot.generatedAt) {
      commitOrQueue(incomingSnapshot);
    }
  }, [incomingSnapshot, snapshot.generatedAt, commitOrQueue]);

  // Flush queued updates as soon as the user is no longer hovering/interacting.
  useEffect(() => {
    if (!isFrozen && pendingSnapshot) {
      setSnapshot(pendingSnapshot);
      setPendingSnapshot(null);
    }
  }, [isFrozen, pendingSnapshot]);

  // Periodic background refresh for live self-sorting.
  useEffect(() => {
    if (pollIntervalMs <= 0) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      try {
        const res = await fetch("/api/living-list", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const next = (await res.json()) as LivingListSnapshot;
        if (!cancelled) commitOrQueue(next);
      } catch {
        // Ignore transient offline/local restart errors.
      }
    }, pollIntervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pollIntervalMs, commitOrQueue]);

  const mutate = useCallback(async (payload: Record<string, unknown>) => {
    try {
      const res = await fetch("/api/living-list", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return;
      const next = (await res.json()) as LivingListSnapshot;
      setSnapshot(next);
      setPendingSnapshot(null);
    } catch {
      // Ignore network failure in offline tests.
    }
  }, []);

  const handleDone = useCallback(
    (id: string) => {
      setExitingIds((prev) => new Set(prev).add(id));
      setTimeout(() => {
        setExitingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        void mutate({ action: "done", id });
      }, 170);
    },
    [mutate],
  );

  const handleSnooze = useCallback(
    (id: string, minutes: number) => {
      setExitingIds((prev) => new Set(prev).add(id));
      setTimeout(() => {
        setExitingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        void mutate({ action: "snooze", id, minutes });
      }, 150);
    },
    [mutate],
  );

  const handleMarkLooked = useCallback(() => {
    void mutate({ action: "mark_looked" });
  }, [mutate]);

  const handleApplyPending = useCallback(() => {
    if (pendingSnapshot) {
      setSnapshot(pendingSnapshot);
      setPendingSnapshot(null);
    }
  }, [pendingSnapshot]);

  const orderKey = useMemo(
    () =>
      LIVING_LIST_SECTION_ORDER.map(
        (sec) => `${sec}:${snapshot.sections[sec].map((r) => r.id).join(",")}`,
      ).join("|"),
    [snapshot],
  );

  const { registerRow } = useLivingListFlip(orderKey);

  const visibleSections: readonly LivingListSection[] =
    variant === "widget"
      ? (["booked_calls", "needs_you", "replies"] as const)
      : LIVING_LIST_SECTION_ORDER;

  return (
    <section
      aria-label="Living list"
      data-variant={variant}
      data-frozen={isFrozen ? "true" : "false"}
      onPointerEnter={() => setPointerInside(true)}
      onPointerLeave={() => setPointerInside(false)}
      onMouseEnter={() => setPointerInside(true)}
      onMouseLeave={() => setPointerInside(false)}
      onFocusCapture={() => setFocusInside(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFocusInside(false);
        }
      }}
      className="flex flex-col gap-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="font-theme-heading text-xl font-semibold tracking-tight text-theme-text">
            {variant === "widget" ? "GigRadar Now" : "Living list"}
          </h2>
          <span className="inline-flex items-center rounded-full border border-theme-surface-border bg-theme-surface-raised px-2 py-0.5 font-theme-mono text-xs tabular-nums text-theme-text-dim">
            {snapshot.totalActive} active
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {pendingSnapshot && (
            <button
              type="button"
              onClick={handleApplyPending}
              className="ll-pressable inline-flex min-h-9 items-center rounded-lg border border-theme-accent bg-theme-surface-raised px-3 py-1 text-xs font-semibold text-theme-accent hover:bg-theme-surface"
            >
              Updates ready — Apply
            </button>
          )}
          {snapshot.counts.replies > 0 && (
            <button
              type="button"
              onClick={handleMarkLooked}
              className="ll-pressable inline-flex min-h-9 items-center rounded-lg border border-theme-surface-border-strong bg-theme-surface-raised px-3 py-1 text-xs font-medium text-theme-text hover:border-theme-accent"
            >
              Mark replies seen
            </button>
          )}
          {variant === "widget" && (
            <Link
              href="/"
              className="ll-pressable inline-flex min-h-9 items-center rounded-lg border border-theme-surface-border-strong bg-theme-surface-raised px-3 py-1 text-xs font-medium text-theme-text hover:border-theme-accent"
            >
              Open Today
            </Link>
          )}
        </div>
      </div>

      {visibleSections.map((section) => {
        const meta = SECTION_META[section];
        const rows =
          variant === "widget"
            ? snapshot.sections[section].slice(0, section === "booked_calls" ? 1 : 2)
            : snapshot.sections[section];

        if (section === "ignored") {
          return (
            <details
              key={section}
              data-section="ignored"
              className="rounded-xl border border-theme-surface-border bg-theme-surface"
            >
              <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-sm font-medium text-theme-text-dim hover:text-theme-text [&::-webkit-details-marker]:hidden">
                <span>{meta.title}</span>
                <span className="rounded-full border border-theme-surface-border px-2 py-0.5 font-theme-mono text-xs tabular-nums">
                  {rows.length}
                </span>
              </summary>
              {rows.length === 0 ? (
                <p className="border-t border-theme-surface-border px-3 py-3 text-xs text-theme-text-dim">
                  {meta.emptyText}
                </p>
              ) : (
                <ul className="divide-y divide-theme-surface-border border-t border-theme-surface-border">
                  {rows.map((row) => (
                    <LivingListRow
                      key={row.id}
                      row={row}
                      compact={variant !== "today"}
                      exiting={exitingIds.has(row.id)}
                      onSnooze={handleSnooze}
                      onDone={handleDone}
                      onInteractionChange={setMenuOpen}
                      rowRef={(el) => registerRow(row.id, el)}
                    />
                  ))}
                </ul>
              )}
            </details>
          );
        }

        return (
          <div key={section} data-section={section} className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-theme-text-dim">
                {meta.title}
              </h3>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 font-theme-mono text-[11px] font-semibold tabular-nums ${meta.badgeTone}`}
              >
                {snapshot.counts[section]}
              </span>
            </div>

            {rows.length === 0 ? (
              <p className="rounded-xl border border-dashed border-theme-surface-border bg-theme-surface/60 px-3 py-3 text-xs text-theme-text-dim">
                {meta.emptyText}
              </p>
            ) : (
              <ul className="divide-y divide-theme-surface-border rounded-xl border border-theme-surface-border bg-theme-surface">
                {rows.map((row) => (
                  <LivingListRow
                    key={row.id}
                    row={row}
                    compact={variant !== "today"}
                    exiting={exitingIds.has(row.id)}
                    onSnooze={handleSnooze}
                    onDone={handleDone}
                    onInteractionChange={setMenuOpen}
                    rowRef={(el) => registerRow(row.id, el)}
                  />
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </section>
  );
}
