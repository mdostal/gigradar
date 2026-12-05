"use client";

// One "Sync statuses" menu listing every registered status tracker (the
// list comes from sync-status-registry.ts's syncStatusSources(), computed
// on the server). Each item keeps its own sync state and shows what the
// sync changed.
import { useState } from "react";
import type { TrackerSyncResult } from "@/lib/trackers/reconcile";
import { reconcileTrackerAction } from "./actions";
import type { SyncStatusSource } from "./sync-status-registry";

type SourceSyncState = { status: "idle" } | { status: "syncing" } | { status: "done"; result: TrackerSyncResult } | { status: "error"; message: string };

export function summarize(result: TrackerSyncResult): string {
  if (result.outcome === "partial") return `Partial sync: read ${result.rows} of ${result.reportedRows} reported rows.`;
  if (result.outcome === "parse-failed") return `Could not read the page: ${result.pageUrl} shows ${result.jobRows} job rows and none could be read. Nothing was changed.`;
  const parts = [`${result.moved.length} moved`];
  if (result.found.length > 0) parts.push(`${result.found.length} newly tracked`);
  if (result.current.length > 0) parts.push(`${result.current.length} already current`);
  if (result.unmatched.length > 0) parts.push(`${result.unmatched.length} unmatched (skipped)`);
  if (result.unknownLabels.length > 0) parts.push(`${result.unknownLabels.length} with a label gigradar does not know`);
  if (result.threadsSynced !== undefined) parts.push(`${result.threadsSynced} message threads synced`);
  return [parts.join(", "), result.threadError].filter(Boolean).join(". ");
}

export function SyncStatusDropdown({ sources }: { sources: readonly SyncStatusSource[] }) {
  const [open, setOpen] = useState(false);
  const [states, setStates] = useState<Record<string, SourceSyncState>>({});

  if (sources.length === 0) return null;

  async function handleSync(source: SyncStatusSource) {
    setStates((prev) => ({ ...prev, [source.id]: { status: "syncing" } }));
    const result = await reconcileTrackerAction(source.id);
    setStates((prev) => ({
      ...prev,
      [source.id]: result.ok ? { status: "done", result: result.data } : { status: "error", message: result.error },
    }));
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex items-center gap-1 rounded-full border border-theme-surface-border bg-theme-surface px-3 py-1 text-sm text-theme-text-dim transition-colors hover:bg-theme-surface-raised"
      >
        Sync statuses
        <span aria-hidden="true">{open ? "▴" : "▾"}</span>
      </button>

      {open && (
        <div className="absolute left-0 top-full z-10 mt-1 w-72 rounded-md border border-theme-surface-border bg-theme-surface p-2 shadow-lg">
          {sources.map((source) => {
            const state = states[source.id] ?? { status: "idle" };
            return (
              <div key={source.id} className="flex flex-col gap-1 border-b border-theme-surface-border py-2 last:border-b-0">
                <button
                  type="button"
                  onClick={() => handleSync(source)}
                  disabled={state.status === "syncing"}
                  className="flex items-center justify-between text-sm text-theme-text hover:text-theme-accent disabled:opacity-50"
                >
                  <span>{source.label}</span>
                  <span className="font-theme-mono text-xs text-theme-text-dim">{state.status === "syncing" ? "Syncing…" : "Sync"}</span>
                </button>
                {state.status === "error" && <p className="text-xs text-red-600">{state.message}</p>}
                {state.status === "done" && <p className="text-xs text-theme-text-dim">{summarize(state.result)}</p>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
