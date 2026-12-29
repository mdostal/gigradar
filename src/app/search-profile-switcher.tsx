"use client";

// Search profiles (#660): which person's search the dashboard shows. Only
// rendered once the install runs more than one search; layout.tsx passes
// the list down, the switch is a server action.
//
// It shows the profile the page on screen was rendered for, which a link
// click can change without re-rendering this layout-level component
// (rendered-profile-client.ts); nav.activeId is the pick when the layout
// rendered. When the two differ (another tab switched, then a link was
// clicked here) the layout is refreshed, so layout widgets such as the now
// strip show and act on the same person as the page.
import { useEffect, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { getRenderedProfile, subscribeRenderedProfile } from "./rendered-profile-client";
import { selectSearchProfileAction } from "./search-profile-actions";

export interface SearchProfileNav {
  activeId: string;
  profiles: { id: string; label: string; status: "active" | "paused" }[];
}

export function SearchProfileSwitcher({ nav }: { nav: SearchProfileNav }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const rendered = useSyncExternalStore(subscribeRenderedProfile, getRenderedProfile, () => null);
  const shown = rendered ?? nav.activeId;
  useEffect(() => {
    if (rendered && rendered !== nav.activeId) router.refresh();
  }, [rendered, nav.activeId, router]);

  return (
    <label className="flex shrink-0 items-center gap-1.5 text-xs text-brand-text-dim" title={error ?? "Search profile shown on every page"}>
      <span className="max-sm:sr-only">Profile</span>
      <select
        aria-label="Search profile"
        value={shown}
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
