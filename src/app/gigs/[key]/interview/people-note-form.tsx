"use client";

import { useActionState } from "react";
import { saveRelationshipNote } from "./people-action";

export function PeopleNoteForm({ gigKey, company }: { gigKey: string; company?: string }) {
  const [message, submit, pending] = useActionState(saveRelationshipNote.bind(null, gigKey), "");
  const field = "block w-full rounded border border-theme-surface-border bg-theme-surface px-2 py-1";

  return (
    <details className="mt-6 rounded-lg border border-theme-surface-border bg-theme-surface p-4">
      <summary className="cursor-pointer font-semibold">Record a contact or interaction</summary>
      <form action={submit} className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
        <label>Name<input className={field} name="name" required /></label>
        <label>Company<input className={field} name="company" defaultValue={company} /></label>
        <label>Role<input className={field} name="role" /></label>
        <label>Source<input className={field} name="source" required /></label>
        <label>Date<input className={field} name="date" type="date" required /></label>
        <label>Type
          <select className={field} name="kind">
            <option value="fact">Fact</option>
            <option value="board-thread">Board thread</option>
            <option value="interview">Interview round</option>
            <option value="call-note">Call note</option>
          </select>
        </label>
        <label className="sm:col-span-2">Note<textarea className={field} name="text" required /></label>
        <div className="flex items-center gap-3 sm:col-span-2">
          <button className="rounded border border-theme-surface-border px-3 py-1" disabled={pending} type="submit">
            {pending ? "Saving…" : "Save note"}
          </button>
          {message && <span role="status">{message}</span>}
        </div>
      </form>
    </details>
  );
}
