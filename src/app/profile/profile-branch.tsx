"use client";

import { useState, useTransition } from "react";
import { loadProfileBranchAction } from "./actions";
import type { BranchDetail, BranchSummary } from "./branch-data";

/** One career-tree branch. Its detail (dates, rules, evidence, children) loads on first open. */
export function ProfileBranch({ branch, path }: { branch: BranchSummary; path: string[] }) {
  const [detail, setDetail] = useState<BranchDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  const myPath = [...path, branch.key];

  const load = (showAll: boolean) =>
    startTransition(async () => {
      try {
        const next = await loadProfileBranchAction(myPath, showAll);
        setDetail(next);
        setFailed(next === null);
      } catch {
        setFailed(true);
      }
    });

  return (
    <li className="my-1.5">
      <details
        className="group"
        onToggle={(e) => {
          if ((e.currentTarget as HTMLDetailsElement).open && !detail && !pending) load(false);
        }}
      >
        <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-md px-2 transition-colors hover:bg-theme-surface-raised [&::-webkit-details-marker]:hidden">
          <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-theme-text-dim transition-transform duration-200 ease-out group-open:rotate-90 motion-reduce:transition-none">
            <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="font-medium text-theme-text">{branch.name}</span>
          <span className="text-xs text-theme-text-dim">
            {branch.kind} · {branch.evidenceCount} source{branch.evidenceCount === 1 ? "" : "s"}
            {branch.childCount > 0 && ` · ${branch.childCount} inside`}
          </span>
        </summary>
        <div className="ml-3 border-l border-theme-surface-border pl-4" aria-busy={pending}>
          {pending && !detail && (
            <div className="my-2 flex flex-col gap-2" aria-hidden="true">
              <div className="h-3 w-2/3 animate-pulse rounded bg-theme-surface-raised motion-reduce:animate-none" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-theme-surface-raised motion-reduce:animate-none" />
            </div>
          )}
          {failed && (
            <p role="alert" className="my-2 text-sm text-theme-err-fg">
              Couldn&apos;t load this branch.{" "}
              <button type="button" className="underline" onClick={() => load(false)}>
                Try again
              </button>
            </p>
          )}
          {detail && (
            <>
              {detail.overrides.map(({ topic, statement }) => (
                <p key={topic} className="text-sm font-medium text-theme-text">Your rule: {statement}</p>
              ))}
              {detail.dates.length > 1 && <p className="text-sm text-theme-warn-fg">Sources disagree on the dates</p>}
              {detail.dates.map(({ start, end, sources, override }, index) => (
                <p key={index} className="text-sm text-theme-text">
                  {start ?? "Unknown start"} – {end ?? "Unknown end"}{" "}
                  <span className="text-theme-text-dim">({override ? "your rule" : `${sources} sources`})</span>
                </p>
              ))}
              {detail.supersededDates.map(({ start, end, sources }, index) => (
                <p key={index} className="text-sm text-theme-text-dim line-through">
                  {start ?? "Unknown start"} – {end ?? "Unknown end"} ({sources} sources, replaced by your rule)
                </p>
              ))}
              {detail.evidence.length > 0 && (
                <ul className="mt-2 flex flex-col gap-2">
                  {detail.evidence.map(({ source, offset, passage }, index) => (
                    <li key={index} className="rounded-md border border-theme-surface-border bg-theme-surface p-2">
                      <p className="break-all font-theme-mono text-xs text-theme-text-dim">
                        {source} · offset {offset}
                      </p>
                      <blockquote className="mt-1 whitespace-pre-wrap text-sm text-theme-text">{passage}</blockquote>
                    </li>
                  ))}
                </ul>
              )}
              {detail.evidenceTotal > detail.evidence.length && (
                <button
                  type="button"
                  onClick={() => load(true)}
                  disabled={pending}
                  className="mt-2 min-h-9 rounded-md px-2 text-sm font-medium text-theme-accent hover:underline disabled:opacity-60"
                >
                  {pending ? "Loading…" : `Show all ${detail.evidenceTotal} sources`}
                </button>
              )}
              {detail.children.length > 0 && (
                <ul className="mt-1">
                  {detail.children.map((child) => (
                    <ProfileBranch key={child.key} branch={child} path={myPath} />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </details>
    </li>
  );
}
