"use client";

// Shows why a Today action failed instead of the generic error screen.
export default function GroupTodayError({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="mx-auto max-w-6xl p-6">
      <h1 className="text-2xl font-bold tracking-tight">Today</h1>
      <p role="alert" className="mt-4">
        That did not work. The usual causes: the answer is not one of the listed choices, or the item was already answered,
        sent or put back in the queue in another tab.
      </p>
      <button type="button" onClick={reset} className="mt-4 rounded border border-brand-border px-3 py-1 text-sm">Back to today</button>
    </main>
  );
}
