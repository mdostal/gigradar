"use client";

import Link from "next/link";

// App-wide error boundary inside the root layout. Without it, any failed
// server action (a dropped connection to the local server, a restart, an
// action that throws) fell through to global-error.tsx, which replaces the
// whole document: no nav, no way back but "Try again". Here the nav and the
// now strip stay on screen, and the user gets a retry plus a way home.
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="mx-auto flex max-w-xl flex-col gap-4 px-6 py-16" aria-labelledby="app-error-title">
      <h1 id="app-error-title" className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">
        That didn&apos;t go through
      </h1>
      <p role="alert" className="text-sm text-theme-text-dim">
        gigradar couldn&apos;t finish that action. Your config and data are untouched. This usually means the local server
        restarted or the connection to it dropped for a moment.
      </p>
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={reset}
          className="min-h-11 rounded-lg bg-theme-accent px-4 text-sm font-semibold text-theme-accent-ink transition-transform active:scale-[0.97]"
        >
          Try again
        </button>
        <Link
          href="/"
          className="inline-flex min-h-11 items-center rounded-lg border border-theme-surface-border px-4 text-sm font-medium text-theme-text hover:border-theme-surface-border-strong"
        >
          Back to Today
        </Link>
      </div>
      {error.digest && <p className="font-theme-mono text-xs text-theme-text-dim">Reference {error.digest}</p>}
    </main>
  );
}
