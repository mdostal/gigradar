"use client";

import Link from "next/link";
import { useState } from "react";
import type { LivingListRow as LivingListRowData } from "@/lib/living-list/types";

const SOURCE_LABELS: Record<LivingListRowData["source"], string> = {
  mail: "Mail",
  calendar: "Calendar",
  interview: "Interview",
  application: "Application",
  issue: "Issue",
  cardea: "Cardea",
};

const SNOOZE_PRESETS = [
  { label: "1 hour", minutes: 60 },
  { label: "Tomorrow", minutes: 24 * 60 },
  { label: "Next week", minutes: 7 * 24 * 60 },
] as const;

export interface LivingListRowProps {
  row: LivingListRowData;
  compact?: boolean;
  exiting?: boolean;
  onSnooze: (id: string, minutes: number) => void;
  onDone: (id: string) => void;
  onInteractionChange?: (active: boolean) => void;
  rowRef?: (el: HTMLLIElement | null) => void;
}

export function LivingListRow({
  row,
  compact = false,
  exiting = false,
  onSnooze,
  onDone,
  onInteractionChange,
  rowRef,
}: LivingListRowProps) {
  const [snoozeOpen, setSnoozeOpen] = useState(false);

  const toggleSnooze = () => {
    const next = !snoozeOpen;
    setSnoozeOpen(next);
    onInteractionChange?.(next);
  };

  const handleSnoozePick = (minutes: number) => {
    setSnoozeOpen(false);
    onInteractionChange?.(false);
    onSnooze(row.id, minutes);
  };

  const primaryActionClass =
    "ll-pressable inline-flex min-h-10 items-center justify-center rounded-lg border border-theme-accent bg-theme-accent px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-theme-accent";

  const secondaryBtnClass =
    "ll-pressable inline-flex min-h-10 items-center justify-center rounded-lg border border-theme-surface-border-strong bg-theme-surface-raised px-2.5 py-1.5 text-xs font-medium text-theme-text hover:border-theme-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-theme-accent";

  return (
    <li
      ref={rowRef}
      data-living-row-id={row.id}
      className={`ll-row-enter flex flex-col gap-2.5 px-3 py-3 transition-colors hover:bg-theme-surface-raised sm:flex-row sm:items-center sm:justify-between ${
        exiting ? "ll-row-exiting pointer-events-none" : ""
      } ${compact ? "py-2.5" : "py-3"}`}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex shrink-0 items-center rounded-md border border-theme-surface-border bg-theme-surface-raised px-1.5 py-0.5 font-theme-mono text-[11px] font-medium uppercase tracking-wide text-theme-text-dim">
            {SOURCE_LABELS[row.source]}
          </span>
          <span className="min-w-0 break-words text-sm font-semibold text-theme-text">
            {row.what}
          </span>
        </div>
        <p className="text-xs leading-relaxed text-theme-text-dim">{row.whyNow}</p>
      </div>

      <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
        {row.primaryAction.href ? (
          row.primaryAction.external ? (
            <a
              href={row.primaryAction.href}
              target="_blank"
              rel="noopener noreferrer"
              className={primaryActionClass}
            >
              {row.primaryAction.label}
            </a>
          ) : (
            <Link href={row.primaryAction.href} className={primaryActionClass}>
              {row.primaryAction.label}
            </Link>
          )
        ) : (
          <button
            type="button"
            onClick={() => onDone(row.id)}
            className={primaryActionClass}
          >
            {row.primaryAction.label}
          </button>
        )}

        {row.section !== "ignored" && (
          <>
            <div className="relative">
              <button
                type="button"
                aria-expanded={snoozeOpen}
                aria-label={`Snooze ${row.what}`}
                onClick={toggleSnooze}
                className={secondaryBtnClass}
              >
                Snooze
              </button>
              {snoozeOpen && (
                <div
                  role="group"
                  aria-label="Snooze duration"
                  className="absolute right-0 z-20 mt-1 flex min-w-36 flex-col gap-1 rounded-lg border border-theme-surface-border-strong bg-theme-surface p-1.5 shadow-lg"
                >
                  {SNOOZE_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => handleSnoozePick(preset.minutes)}
                      className="ll-pressable min-h-9 rounded-md px-2.5 py-1.5 text-left text-xs font-medium text-theme-text hover:bg-theme-surface-raised"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              type="button"
              aria-label={`Mark ${row.what} done`}
              onClick={() => onDone(row.id)}
              className={secondaryBtnClass}
            >
              Done
            </button>
          </>
        )}
      </div>
    </li>
  );
}
