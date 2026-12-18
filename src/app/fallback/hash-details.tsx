"use client";

import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

/**
 * A <details> section that opens itself when the URL hash points at it (a
 * jump link such as "#mail"), so collapsing a heavy section never hides it
 * from a link. Closed by default unless `defaultOpen`.
 *
 * `defaultOpen` is only the first render's state. It often comes from live
 * data (e.g. "open while the kill switch is on"), and a save that changes
 * that data re-renders with a new value; following it would snap the section
 * shut under the user, hiding the "Saved" confirmation they just earned.
 * After mount the user (or a jump link) owns open/closed.
 */
export function HashDetails({
  id,
  summary,
  hint,
  defaultOpen = false,
  openOn = [],
  children,
}: {
  id: string;
  /** Other hash ids that should open this section too (e.g. its wrapping section's id). */
  openOn?: string[];
  summary: ReactNode;
  hint?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    const openIfTargeted = () => {
      const hash = decodeURIComponent(window.location.hash.slice(1));
      if (!hash || !ref.current) return;
      const target = hash === id || openOn.includes(hash) ? ref.current : document.getElementById(hash);
      if (target && ref.current.contains(target)) {
        ref.current.open = true;
        if (target !== ref.current) requestAnimationFrame(() => target.scrollIntoView({ block: "start" }));
      }
    };
    openIfTargeted();
    window.addEventListener("hashchange", openIfTargeted);
    return () => window.removeEventListener("hashchange", openIfTargeted);
  }, [id, openOn.join(" ")]);

  return (
    <details
      ref={ref}
      id={id}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group scroll-mt-28 rounded-xl border border-theme-surface-border bg-theme-surface open:bg-theme-page-bg"
    >
      <summary className="grid min-h-14 cursor-pointer list-none grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr_auto] rounded-xl px-4 py-3 outline-offset-2 transition-colors hover:bg-theme-surface-raised [&::-webkit-details-marker]:hidden">
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          className="h-4 w-4 shrink-0 text-theme-text-dim transition-transform duration-200 ease-out group-open:rotate-90 motion-reduce:transition-none"
        >
          <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="font-theme-heading text-lg font-semibold tracking-tight text-theme-text">{summary}</span>
        {hint && <span className="col-start-2 text-sm text-theme-text-dim sm:col-start-3 sm:text-right">{hint}</span>}
      </summary>
      <div className="px-4 pb-5 pt-1">{children}</div>
    </details>
  );
}
