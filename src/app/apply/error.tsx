"use client";

// Shows why an /apply action failed (an answer that is not one of the
// choices, an item that is already answered) instead of the generic
// app-wide error screen.
export default function ApplyError({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="mx-auto max-w-6xl p-6">
      <h1 className="text-2xl font-bold tracking-tight">Apply</h1>
      <p role="alert" className="mt-4">
        That did not work. The usual causes: the answer is not one of the listed choices, or the item was already answered,
        dismissed or requeued in another tab.
      </p>
      <button type="button" onClick={reset} className="mt-4 rounded border border-brand-border px-3 py-1 text-sm">Back to the apply queue</button>
    </main>
  );
}
