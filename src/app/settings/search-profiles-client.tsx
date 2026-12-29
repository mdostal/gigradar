"use client";

// Settings → Search profiles (#660): add, pause, resume and remove another
// person's search. A new one starts in manual submit mode and records what
// the person agreed may be sent for them.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ActionResult } from "@/lib/actions/result";
import {
  addSearchProfileAction,
  pauseSearchProfileAction,
  removeSearchProfileAction,
  resumeSearchProfileAction,
  selectSearchProfileAction,
} from "../search-profile-actions";

export interface SearchProfileRow {
  id: string;
  label: string;
  status: "active" | "paused";
  isDefault: boolean;
  mayShare: string[];
  agreedAt?: string;
}

const TYPES = ["contract", "fractional", "contract-to-hire", "full-time"] as const;
const input = "w-full rounded-md border border-theme-surface-border bg-theme-bg px-2 py-1 text-sm text-theme-text";
const button = "rounded-md border border-theme-surface-border px-2 py-1 text-xs font-medium text-theme-text hover:border-theme-surface-border-strong disabled:opacity-50";

export function SearchProfilesClient({ rows, activeId }: { rows: SearchProfileRow[]; activeId: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  function run(action: () => Promise<ActionResult<unknown>>, ok: string, after?: () => void) {
    startTransition(async () => {
      const result = await action();
      setMessage(result.ok ? ok : result.error);
      if (result.ok) after?.();
      router.refresh();
    });
  }

  return (
    <div className="mt-3 flex flex-col gap-4">
      <ul className="flex flex-col gap-2">
        {rows.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-theme-surface-border bg-theme-surface px-3 py-2 text-sm">
            <span className="font-medium text-theme-text">{p.label}</span>
            <code className="font-theme-mono text-xs text-theme-text-dim">{p.id}</code>
            <span className="text-xs text-theme-text-dim">{p.isDefault ? "your own search" : p.status}</span>
            {p.id === activeId && <span className="text-xs font-semibold text-theme-text">shown now</span>}
            {!p.isDefault && <span className="text-xs text-theme-text-dim">may send: {p.mayShare.join(", ")}</span>}
            <span className="ml-auto flex gap-1.5">
              {p.id !== activeId && (
                <button type="button" className={button} disabled={pending} onClick={() => run(() => selectSearchProfileAction(p.id), `Showing ${p.label}.`)}>
                  Show
                </button>
              )}
              {!p.isDefault && p.status === "active" && (
                <button type="button" className={button} disabled={pending} onClick={() => run(() => pauseSearchProfileAction(p.id), `Paused ${p.label}.`)}>
                  Pause
                </button>
              )}
              {!p.isDefault && p.status === "paused" && (
                <button type="button" className={button} disabled={pending} onClick={() => run(() => resumeSearchProfileAction(p.id), `Resumed ${p.label}.`)}>
                  Resume
                </button>
              )}
              {!p.isDefault && (
                <button
                  type="button"
                  className={button}
                  disabled={pending}
                  onClick={() => {
                    const confirm = window.prompt(`Remove ${p.label} and delete all of their data on this install? Type "${p.id}" to confirm.`);
                    if (confirm !== null) run(() => removeSearchProfileAction(p.id, confirm), `Removed ${p.label} and deleted their data.`);
                  }}
                >
                  Remove
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>

      <details className="rounded-lg border border-theme-surface-border bg-theme-surface p-3">
        <summary className="cursor-pointer text-sm font-medium text-theme-text">Add a search for another person</summary>
        <form
          className="mt-3 grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const data = new FormData(form);
            run(() => addSearchProfileAction(data), "Added. It starts in manual submit mode: nothing is sent until you change that for them.", () => form.reset());
          }}
        >
          <label className="text-xs text-theme-text-dim">Name<input name="name" required className={input} /></label>
          <label className="text-xs text-theme-text-dim">Label (optional)<input name="label" className={input} /></label>
          <label className="text-xs text-theme-text-dim">Roles (comma separated)<input name="roles" className={input} /></label>
          <label className="text-xs text-theme-text-dim">Skills (comma separated)<input name="skills" className={input} /></label>
          <label className="text-xs text-theme-text-dim">Timezone<input name="timezone" placeholder="UTC" className={input} /></label>
          <label className="text-xs text-theme-text-dim">Hourly floor<input name="minRate" type="number" min="1" required className={input} /></label>
          <label className="text-xs text-theme-text-dim">High hourly rate (optional)<input name="highRate" type="number" min="1" className={input} /></label>
          <fieldset className="text-xs text-theme-text-dim">
            <legend>Engagement types</legend>
            <span className="flex flex-wrap gap-2">
              {TYPES.map((t) => (
                <label key={t} className="flex items-center gap-1">
                  <input type="checkbox" name="types" value={t} defaultChecked={t === "contract"} />
                  {t}
                </label>
              ))}
              <label className="flex items-center gap-1">
                <input type="checkbox" name="remoteOnly" /> remote only
              </label>
            </span>
          </fieldset>
          <label className="text-xs text-theme-text-dim sm:col-span-2">
            What they agreed may be sent for them (comma separated, e.g. name, email, resume, rate)
            <input name="mayShare" required className={input} />
          </label>
          <label className="text-xs text-theme-text-dim sm:col-span-2">How and when they agreed (optional)<input name="consentNote" className={input} /></label>
          <p className="text-xs text-theme-text-dim sm:col-span-2">
            Only your public, sign-in-free sources are copied. Their keys, sign-ins, resumes and answers are added with their profile selected.
          </p>
          <div className="sm:col-span-2">
            <button type="submit" className={button} disabled={pending}>Add search profile</button>
          </div>
        </form>
      </details>
      {message && <p role="status" className="text-sm text-theme-text-dim">{message}</p>}
    </div>
  );
}
