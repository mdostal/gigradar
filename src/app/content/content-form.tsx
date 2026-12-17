"use client";

import { useActionState, type ReactNode } from "react";
import { changeContent } from "./actions";

export function ContentForm({ action, children, label }: { action: string; children?: ReactNode; label: string }) {
  const [message, submit, pending] = useActionState(changeContent, "");
  return (
    <form action={submit} className="flex flex-col items-start gap-2" onSubmit={(event) => {
      if (action === "delete" && !window.confirm("Delete this item from the content library?")) event.preventDefault();
    }}>
      <input type="hidden" name="action" value={action} />
      {children}
      <button type="submit" disabled={pending} className="rounded border border-theme-surface-border-strong px-3 py-1 text-sm disabled:opacity-50">
        {pending ? "Working…" : label}
      </button>
      {message && <span role="status" className="text-sm text-theme-text">{message}</span>}
    </form>
  );
}
