"use client";

// Search profiles (#660): which person's search the dashboard shows. Only
// rendered once the install runs more than one search; layout.tsx passes
// the list down, the switch is a server action.
//
// The pick is one value for the whole server, so this tab also tells every
// request it sends which profile its page was rendered for; server actions
// run for that profile (profile-binding.ts), not for whatever another tab
// or a switch mid-action picked since.
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { selectSearchProfileAction } from "./search-profile-actions";

export interface SearchProfileNav {
  activeId: string;
  profiles: { id: string; label: string; status: "active" | "paused" }[];
}

// The same name as RENDERED_PROFILE_HEADER in profile-binding.ts, a server
// module this client file cannot import. Nothing is sent while no switcher
// is mounted (one profile), so actions then follow the pick.
const RENDERED_PROFILE_HEADER = "x-gigradar-profile";
let renderedProfileId: string | null = null;
let fetchWrapped = false;

function sendRenderedProfile(): void {
  if (fetchWrapped || typeof window === "undefined") return;
  fetchWrapped = true;
  const original = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (!renderedProfileId) return original(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(RENDERED_PROFILE_HEADER, renderedProfileId);
    return original(input, { ...init, headers });
  };
}

export function SearchProfileSwitcher({ nav }: { nav: SearchProfileNav }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    sendRenderedProfile();
    renderedProfileId = nav.activeId;
    return () => {
      renderedProfileId = null;
    };
  }, [nav.activeId]);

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
