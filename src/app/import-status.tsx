"use client";

import { useEffect, useState } from "react";

const dateFormat = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

export function ImportStatus() {
  const [status, setStatus] = useState<string | null | undefined>();

  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch("/api/import-status", { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error("Import status unavailable");
        const { lastSyncedAt } = await response.json();
        if (!controller.signal.aborted) setStatus(lastSyncedAt);
      } catch {
        if (!controller.signal.aborted) setStatus(undefined);
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, []);

  return (
    <p className="inline-flex flex-wrap items-center gap-x-1.5 rounded-md border border-theme-surface-border bg-theme-surface px-2 py-1 text-xs text-theme-text-dim">
      <span
        aria-hidden="true"
        className={`inline-block h-1.5 w-1.5 rounded-full ${typeof status === "string" ? "bg-theme-status-connected" : "bg-theme-status-needslogin"}`}
      />
      <span>Applications log synced</span>
      {typeof status === "string" ? (
        <time dateTime={status} className="font-theme-mono text-theme-text">{dateFormat.format(new Date(status))} UTC</time>
      ) : (
        <span className="text-theme-text">{status === null ? "not yet" : "status unavailable"}</span>
      )}
    </p>
  );
}
