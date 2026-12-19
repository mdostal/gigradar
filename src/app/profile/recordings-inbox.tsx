"use client";

import type { Evaluation } from "@/lib/store/interview-evaluations";
import { InterviewScorecard, type RoundChoice } from "./interview-scorecard";
import { useState } from "react";
import {
  filterRecordings,
  type RecordingAdapterStatus,
  type RecordingItem,
  type RecordingProvider,
} from "@/lib/recordings/adapters";

const FIRST_RECORDINGS = 5;

export function RecordingsInbox({
  adapters,
  recordings, rounds, evaluations,
}: {
  adapters: RecordingAdapterStatus[];
  recordings: RecordingItem[];
  rounds: RoundChoice[];
  evaluations: Record<string, Evaluation | null>;
}) {
  const [provider, setProvider] = useState<RecordingProvider | "all">("all");
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);

  const filtered = filterRecordings(recordings, { provider, query });
  // Newest first; the rest stay one click away unless a filter is narrowing the list.
  const narrowing = provider !== "all" || query.trim().length > 0;
  const visible = showAll || narrowing ? filtered : filtered.slice(0, FIRST_RECORDINGS);

  return (
    <section
      aria-label="Unified Recordings Inbox"
      className="rounded-lg border border-theme-surface-border bg-theme-surface p-4 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-theme-text">
            Recordings Inbox (Circleback · Fathom · Loom · Manual)
          </h2>
          <p className="text-xs text-theme-text-dim">
            Link call recordings to engagements for retainer burn tracking or extract experience
            nodes.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {adapters.map((a) => (
            <span
              key={a.provider}
              className={[
                "rounded border px-2 py-0.5 text-xs font-medium",
                a.configured
                  ? "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg"
                  : "border-theme-muted-border bg-theme-muted-bg text-theme-muted-fg",
              ].join(" ")}
            >
              {a.label}: {a.configured ? "connected" : `set ${a.envHint}`}
            </span>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <label htmlFor="recordings-provider-filter" className="sr-only">
          Filter recordings by platform
        </label>
        <select
          id="recordings-provider-filter"
          value={provider}
          onChange={(e) => setProvider(e.target.value as RecordingProvider | "all")}
          className="rounded border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1 text-xs text-theme-text"
        >
          <option value="all">All platforms</option>
          <option value="circleback">Circleback</option>
          <option value="fathom">Fathom</option>
          <option value="manual">Manual</option>
          <option value="loom">Loom</option>
        </select>

        <label htmlFor="recordings-search" className="sr-only">
          Search recordings
        </label>
        <input
          id="recordings-search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search title, summary, participant..."
          className="min-w-[200px] flex-1 rounded border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1 text-xs text-theme-text"
        />
      </div>

      {filtered.length === 0 ? (
        <p className="text-xs text-theme-text-dim">
          No recordings synced yet. Configure Circleback, Fathom, or Loom to populate this feed.
        </p>
      ) : (
        <ul className="space-y-2">
          {visible.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-theme-surface-border bg-theme-surface-raised p-3 text-xs"
            >
              <div>
                <div className="font-medium text-theme-text">{item.title}</div>
                <div className="text-theme-text-dim">
                  {item.provider} · {item.durationMinutes > 0 && item.durationMinutes + "m · "}{item.recordedAt}
                </div>
              </div>
              <InterviewScorecard episodeId={Number(item.id)} rounds={rounds} evaluation={evaluations[item.id] ?? null} />
              {item.url && (
                <a
                  href={item.url}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded border border-theme-surface-border bg-theme-surface px-2 py-1 font-medium text-theme-text hover:border-theme-accent"
                >
                  Open
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      {visible.length < filtered.length && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="rounded-md px-2 py-1 text-xs font-medium text-theme-accent hover:underline"
        >
          Show all {filtered.length} recordings
        </button>
      )}
    </section>
  );
}
