"use client";

// Shows why an /answers action failed instead of the generic app-wide error
// screen.
export default function AnswersError({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="mx-auto max-w-6xl p-6">
      <h1 className="text-2xl font-bold tracking-tight">Saved answers</h1>
      <p role="alert" className="mt-4">
        That did not work. The usual causes: the answer was changed or removed after this page loaded (review it again
        before confirming), or the edited answer was empty.
      </p>
      <button type="button" onClick={reset} className="mt-4 rounded border border-brand-border px-3 py-1 text-sm">Back to saved answers</button>
    </main>
  );
}
