"use client";

import { useDeferredValue, useMemo, useState } from "react";
import type { BranchSummary } from "./branch-data";
import { ProfileBranch } from "./profile-branch";

const PAGE = 40;
const GROUPS = [
  { id: "employers", label: "Employers" },
  { id: "people", label: "People" },
  { id: "other", label: "Other" },
] as const;

/** The career tree's roots, grouped, filterable by name, and paged so a large tree stays a light page. */
export function ProfileTree({ groups }: { groups: Record<(typeof GROUPS)[number]["id"], BranchSummary[]> }) {
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query.trim().toLowerCase());
  const [shown, setShown] = useState<Record<string, number>>({});
  const filtered = useMemo(() => {
    const out = { people: [], employers: [], other: [] } as Record<(typeof GROUPS)[number]["id"], BranchSummary[]>;
    for (const g of GROUPS) {
      const list = [...groups[g.id]].sort((a, b) => b.evidenceCount - a.evidenceCount);
      out[g.id] = deferred ? list.filter((b) => b.name.toLowerCase().includes(deferred)) : list;
    }
    return out;
  }, [groups, deferred]);
  const total = GROUPS.reduce((n, g) => n + filtered[g.id].length, 0);

  return (
    <section aria-labelledby="career-tree-heading" className="mt-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h2 id="career-tree-heading" className="font-theme-heading text-xl font-semibold tracking-tight text-theme-text">
          Career tree
        </h2>
        <label className="flex min-w-64 flex-1 flex-col gap-1 sm:max-w-xs">
          <span className="text-xs font-medium text-theme-text-dim">Find a person, employer or topic</span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name"
            className="min-h-10 rounded-md border border-theme-surface-border-strong bg-theme-surface px-3 text-sm text-theme-text placeholder:text-theme-text-dim"
          />
        </label>
      </div>
      <p className="mt-1 text-sm text-theme-text-dim" aria-live="polite">
        {deferred ? `${total} match${total === 1 ? "" : "es"}` : "Most-cited first. Open a branch to see its dates and sources."}
      </p>
      {GROUPS.map((g) => {
        const list = filtered[g.id];
        if (list.length === 0) return null;
        const limit = shown[g.id] ?? PAGE;
        return (
          <div key={g.id} className="mt-5">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-theme-text-dim">
              {g.label} <span className="tabular-nums">({list.length})</span>
            </h3>
            <ul className="mt-1">
              {list.slice(0, limit).map((branch) => (
                <ProfileBranch key={branch.key} branch={branch} path={[]} />
              ))}
            </ul>
            {list.length > limit && (
              <button
                type="button"
                onClick={() => setShown({ ...shown, [g.id]: limit + PAGE * 5 })}
                className="mt-1 min-h-9 rounded-md px-2 text-sm font-medium text-theme-accent hover:underline"
              >
                Show more ({list.length - limit} left)
              </button>
            )}
          </div>
        );
      })}
    </section>
  );
}
