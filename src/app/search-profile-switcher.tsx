"use client";

// Search profiles (#660): which person's search the dashboard shows. Only
// rendered once the install runs more than one search; layout.tsx passes
// the list down, the switch is a server action.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { selectSearchProfileAction } from "./search-profile-actions";

export interface SearchProfileNav {
  activeId: string;
  profiles: { id: string; label: string; status: "active" | "paused" }[];
}

export function SearchProfileSwitcher({ nav }: { nav: SearchProfileNav }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <label className="flex shrink-0 items-center gap-1.5 text-xs text-brand-text-dim" title={error ?? "Search profile shown on every page"}>
      <span className="max-sm:sr-only">Profile</span>
      <select
        aria-label="Search profile"
        value={nav.activeId}
        disabled={pending}
        onChange={(e) => {
          const id = e.target.value;
          startTransition(async () => {
            const result = await selectSearchProfileAction(id);
            setError(result.ok ? null : result.error);
            router.refresh();
          });
        }}
        className="max-w-[10rem] truncate rounded-md border border-brand-border bg-brand-bg-elevated px-1.5 py-1 text-xs font-medium text-brand-text"
      >
        {nav.profiles.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
            {p.status === "paused" ? " (paused)" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}
