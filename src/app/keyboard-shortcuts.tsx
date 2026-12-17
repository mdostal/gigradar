"use client";

// Keyboard shortcuts for the whole app: "g" then a letter jumps to a page,
// "/" focuses the page's filter, "?" lists the shortcuts. Ignored while typing.
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

export const GO_SHORTCUTS = [
  { key: "t", href: "/", label: "Today" },
  { key: "p", href: "/pipeline", label: "Pipeline" },
  { key: "a", href: "/apply", label: "Apply queue" },
  { key: "e", href: "/engagements", label: "Engagements" },
  { key: "r", href: "/profile", label: "Profile" },
  { key: "s", href: "/settings", label: "Settings" },
] as const;

const PENDING_MS = 1200;

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
}

export function KeyboardShortcuts() {
  const router = useRouter();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [pendingGo, setPendingGo] = useState(false);

  useEffect(() => {
    let timer: number | undefined;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (pendingGo) {
        const hit = GO_SHORTCUTS.find((s) => s.key === e.key.toLowerCase());
        setPendingGo(false);
        window.clearTimeout(timer);
        if (hit) {
          e.preventDefault();
          router.push(hit.href);
        }
        return;
      }
      if (e.key === "g") {
        setPendingGo(true);
        timer = window.setTimeout(() => setPendingGo(false), PENDING_MS);
      } else if (e.key === "?") {
        e.preventDefault();
        dialogRef.current?.showModal();
      } else if (e.key === "/") {
        const filter = document.querySelector<HTMLInputElement>('main input[type="search"], main [data-shortcut-filter]');
        if (filter) {
          e.preventDefault();
          filter.focus();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.clearTimeout(timer);
    };
  }, [pendingGo, router]);

  return (
    <>
      <p role="status" aria-live="polite" className="sr-only">
        {pendingGo ? "Go to: press t, p, a, e, r or s" : ""}
      </p>
      {pendingGo && (
        <div
          aria-hidden="true"
          className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-theme-surface-border-strong bg-theme-surface-raised px-3 py-2 font-theme-mono text-xs text-theme-text shadow-lg [animation:pop-in_140ms_var(--ease-out-quart)_both]"
        >
          g → {GO_SHORTCUTS.map((s) => `${s.key} ${s.label}`).join(" · ")}
        </div>
      )}
      <dialog
        ref={dialogRef}
        aria-labelledby="shortcuts-title"
        className="m-auto w-[min(28rem,calc(100vw-2rem))] rounded-xl border border-theme-surface-border-strong bg-theme-surface p-5 text-theme-text shadow-xl backdrop:bg-black/50 open:[animation:pop-in_160ms_var(--ease-out-quart)_both]"
        onClick={(e) => {
          if (e.target === e.currentTarget) e.currentTarget.close();
        }}
      >
        <h2 id="shortcuts-title" className="font-theme-heading text-lg font-semibold">
          Keyboard shortcuts
        </h2>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          {GO_SHORTCUTS.map((s) => (
            <div key={s.key} className="contents">
              <dt>
                <kbd className="rounded border border-theme-surface-border-strong bg-theme-surface-raised px-1.5 font-theme-mono text-xs">g</kbd>{" "}
                <kbd className="rounded border border-theme-surface-border-strong bg-theme-surface-raised px-1.5 font-theme-mono text-xs">{s.key}</kbd>
              </dt>
              <dd className="text-theme-text-dim">Go to {s.label}</dd>
            </div>
          ))}
          <dt>
            <kbd className="rounded border border-theme-surface-border-strong bg-theme-surface-raised px-1.5 font-theme-mono text-xs">/</kbd>
          </dt>
          <dd className="text-theme-text-dim">Focus this page&rsquo;s filter</dd>
          <dt>
            <kbd className="rounded border border-theme-surface-border-strong bg-theme-surface-raised px-1.5 font-theme-mono text-xs">?</kbd>
          </dt>
          <dd className="text-theme-text-dim">Show this list</dd>
        </dl>
        <form method="dialog" className="mt-5 flex justify-end">
          <button className="rounded-md border border-theme-surface-border-strong bg-theme-surface-raised px-3 py-1.5 text-sm font-medium">
            Close
          </button>
        </form>
      </dialog>
    </>
  );
}
