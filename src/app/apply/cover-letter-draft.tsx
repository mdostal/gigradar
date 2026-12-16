"use client";

import { useActionState } from "react";
import { draftCoverLetterAction } from "./actions";

export function CoverLetterDraft({ id, choice }: { id: number; choice: "write" | "short note" }) {
  const [result, draft, pending] = useActionState(() => draftCoverLetterAction(id), null);
  return (
    <form action={draft} className="mt-3 space-y-2">
      <button type="submit" disabled={pending} className="rounded border border-brand-border px-3 py-1 text-sm disabled:opacity-50">
        {pending ? "Drafting…" : choice === "write" ? "Draft cover letter" : "Draft short note"}
      </button>
      {result?.error && <p role="alert" className="text-sm">{result.error}</p>}
      {result?.warnings?.map(warning => <p key={warning} role="alert" className="text-sm">{warning}</p>)}
      {result?.text && <div aria-live="polite">
        <label htmlFor={`letter-${id}`} className="block text-sm">Draft for review</label>
        <textarea key={result.text} id={`letter-${id}`} defaultValue={result.text} rows={5}
          className="mt-1 w-full rounded border border-brand-border bg-transparent p-2" />
      </div>}
    </form>
  );
}
