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
    <p className="mt-2 text-sm text-muted-foreground">
      LinkedIn queue and applications log · Last synced{" "}
      {typeof status === "string" ? (
        <time dateTime={status}>{dateFormat.format(new Date(status))} UTC</time>
      ) : status === null ? "— no successful sync yet" : "— unavailable"}
    </p>
  );
}
